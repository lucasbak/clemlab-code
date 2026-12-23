import v8 from "node:v8"
import { EmptyRequest } from "@shared/proto/cline/common"
import { State } from "@shared/proto/cline/state"
import { telemetryService } from "@/services/telemetry"
import { ExtensionState } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import { CoalescingStream } from "../coalescing-stream"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { buildStateEnvelope, StateSnapshot } from "./state-envelope"

type Subscriber = {
	stream: StreamingResponseHandler<State>
	/**
	 * The view this subscriber belongs to (undefined = the default view: the
	 * sidebar and paired remote devices, which show the host's focused task).
	 * A view-bound subscriber — an editor-tab panel — is pushed the snapshot of
	 * the conversation its own view shows.
	 */
	viewId?: string
	queue: CoalescingStream<StateSnapshot>
	/** Rolling byte budget window (see SUBSCRIBER_BYTE_BUDGET_BYTES). */
	windowStart: number
	bytesInWindow: number
	bytesDroppedInWindow: number
	/**
	 * The newest snapshot this subscriber was not allowed to receive because the
	 * window's byte budget was spent. Delivered as soon as the window rolls over
	 * (see flushOwedSnapshots), so a burst never leaves the view stale.
	 */
	owed?: StateSnapshot
	/** Last observed queue coalescing counter, for telemetry deltas. */
	lastCoalesced: number
}

// Coalescing window for state snapshots. Snapshots are idempotent (the webview
// is a convergent replica), so a burst of sendStateUpdate() calls collapses
// into one trailing push carrying the newest state. This caps the push rate at
// ~1/MIN_INTERVAL_MS per second regardless of how often callers request a
// state rebuild.
const MIN_INTERVAL_MS = 150

// Watchdog for a single subscriber's send. `webview.postMessage()` can hang
// when the webview is hidden, reloaded or disposed; a send that has not settled
// after this long is abandoned and retried with the newest snapshot instead of
// wedging that subscriber forever.
const SEND_TIMEOUT_MS = 5_000

// Heap pressure guard. Above this fraction of the V8 heap limit the push is
// deferred (with a short backoff) instead of serializing yet another snapshot
// into an already-full heap — the failure mode this guard prevents is the
// extension host dying with "JavaScript heap out of memory".
export const HEAP_PRESSURE_RATIO = 0.7
export const HEAP_PRESSURE_BACKOFF_MS = 1_000
const HEAP_PRESSURE_LOG_INTERVAL_MS = 30_000

// Per-subscriber byte budget: a consumer that is being handed more than this
// much state per window is shed (pushes skipped) for the rest of the window
// instead of growing the host's retained memory. The first push of a window is
// always allowed so a single large snapshot can never wedge the stream.
export const SUBSCRIBER_BYTE_BUDGET_BYTES = 4 * 1024 * 1024
export const SUBSCRIBER_BYTE_WINDOW_MS = 10_000

const subscribers = new Map<StreamingResponseHandler<State>, Subscriber>()
/** The controller that owns the subscribers; used to build a view's own snapshot. */
let stateController: Controller | undefined

type StateUpdateListener = (state: ExtensionState) => void

const stateUpdateListeners = new Set<StateUpdateListener>()

/**
 * Registers a listener called with every coalesced state snapshot pushed to
 * subscribers. The remote bridge's notifier observes the same stream the webview
 * and remote clients do, so it needs no polling of its own.
 */
export function addStateUpdateListener(listener: StateUpdateListener): () => void {
	stateUpdateListeners.add(listener)
	return () => {
		stateUpdateListeners.delete(listener)
	}
}

let latestState: ExtensionState | undefined
let flushTimer: NodeJS.Timeout | undefined
let flushWaiters: Array<() => void> = []
let heapPressureBackoffUntil = 0
let lastHeapPressureLog = 0

/** Pure helper: is the heap above `ratio` of its limit? */
export function isHeapUnderPressure(heapUsed: number, heapLimit: number, ratio = HEAP_PRESSURE_RATIO): boolean {
	return heapLimit > 0 && heapUsed / heapLimit >= ratio
}

/**
 * Subscribe to state updates.
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToState(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<State>,
	requestId?: string,
): Promise<void> {
	const queue = new CoalescingStream<StateSnapshot>({
		name: "state_subscription",
		sendTimeoutMs: SEND_TIMEOUT_MS,
		send: (snapshot) => responseStream(snapshot, false),
		onError: (error) => {
			Logger.error("Error sending state update:", error)
			removeSubscriber(responseStream)
		},
	})
	stateController = controller
	const subscriber: Subscriber = {
		stream: responseStream,
		viewId: controller.currentViewId?.(),
		queue,
		windowStart: Date.now(),
		bytesInWindow: 0,
		bytesDroppedInWindow: 0,
		lastCoalesced: 0,
	}
	subscribers.set(responseStream, subscriber)

	// Register cleanup when the connection is closed
	const cleanup = () => removeSubscriber(responseStream)
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "state_subscription" }, responseStream)
	}

	// Send the initial state (built fresh, bypassing the coalescing window so a
	// new subscriber does not wait for the next push).
	let initialStateSnapshot: StateSnapshot
	try {
		const initialState = await controller.getStateToPostToWebview()
		initialStateSnapshot = buildStateEnvelope(initialState)
	} catch (error) {
		Logger.error("Error building initial state:", error)
		cleanup()
		return
	}

	recordSnapshotTelemetry(initialStateSnapshot)

	try {
		await subscriber.queue.sendInitial(initialStateSnapshot)
	} catch (error) {
		Logger.error("Error sending initial state:", error)
		cleanup()
	}
}

/**
 * Send a state update to all active subscribers.
 *
 * The state is coalesced (latest-wins) and delivered at most once per
 * MIN_INTERVAL_MS, with at most one send in flight per subscriber — see
 * CoalescingStream. The returned promise resolves once the snapshot carrying
 * this state has been handed to every subscriber's queue.
 *
 * @param state The state to send
 */
export async function sendStateUpdate(state: ExtensionState): Promise<void> {
	latestState = state
	const delivered = new Promise<void>((resolve) => {
		flushWaiters.push(resolve)
	})
	scheduleFlush()
	return delivered
}

function scheduleFlush(delayMs = MIN_INTERVAL_MS): void {
	if (flushTimer) {
		return
	}
	flushTimer = setTimeout(() => {
		flushTimer = undefined
		void flushLatestState()
	}, delayMs)
	flushTimer.unref?.()
}

function resolveWaiters(waiters: Array<() => void>): void {
	for (const resolve of waiters) {
		resolve()
	}
}

async function flushLatestState(): Promise<void> {
	const state = latestState
	const waiters = flushWaiters
	flushWaiters = []

	if (!state) {
		resolveWaiters(waiters)
		return
	}

	// Heap pressure guard: defer the push (keeping the latest state) rather than
	// serializing another snapshot into an already-full heap.
	const now = Date.now()
	if (now < heapPressureBackoffUntil) {
		resolveWaiters(waiters)
		scheduleFlush(heapPressureBackoffUntil - now)
		return
	}
	if (isHeapUnderPressure(process.memoryUsage().heapUsed, v8.getHeapStatistics().heap_size_limit)) {
		heapPressureBackoffUntil = now + HEAP_PRESSURE_BACKOFF_MS
		if (now - lastHeapPressureLog >= HEAP_PRESSURE_LOG_INTERVAL_MS) {
			lastHeapPressureLog = now
			const heapUsed = process.memoryUsage().heapUsed
			const heapLimit = v8.getHeapStatistics().heap_size_limit
			Logger.warn(
				`[StateService] heap at ${(heapUsed / 1048576).toFixed(0)}MB / ${(heapLimit / 1048576).toFixed(0)}MB — deferring state push by ${HEAP_PRESSURE_BACKOFF_MS}ms`,
			)
			telemetryService.captureStatePushEvent("heap_guard")
		}
		resolveWaiters(waiters)
		scheduleFlush(HEAP_PRESSURE_BACKOFF_MS)
		return
	}

	latestState = undefined

	let snapshot: StateSnapshot
	try {
		snapshot = buildStateEnvelope(state)
	} catch (error) {
		Logger.error("Error serializing state update:", error)
		resolveWaiters(waiters)
		return
	}

	const sizeBytes = recordSnapshotTelemetry(snapshot)

	// Observers (the remote bridge's notifier) see the coalesced state exactly
	// once per flush, so a burst of pushes cannot produce a burst of notifications.
	for (const listener of stateUpdateListeners) {
		try {
			listener(state)
		} catch (error) {
			Logger.error("[StateService] state update listener failed:", error)
		}
	}

	// A view-bound subscriber (an editor-tab panel) is pushed the snapshot of the
	// conversation its own view shows, built fresh so two views can show two
	// conversations. The default view's snapshot is the one built above.
	const viewSnapshots = new Map<string, StateSnapshot>()
	for (const viewId of new Set(
		[...subscribers.values()].flatMap((subscriber) => (subscriber.viewId ? [subscriber.viewId] : [])),
	)) {
		const viewSnapshot = await buildViewSnapshot(viewId)
		if (viewSnapshot) {
			viewSnapshots.set(viewId, viewSnapshot)
		}
	}

	let droppedForBudget = 0
	let coalesced = 0
	for (const subscriber of subscribers.values()) {
		coalesced += subscriber.queue.getStats().coalesced - subscriber.lastCoalesced
		subscriber.lastCoalesced = subscriber.queue.getStats().coalesced

		if (now - subscriber.windowStart >= SUBSCRIBER_BYTE_WINDOW_MS) {
			if (subscriber.bytesDroppedInWindow > 0) {
				Logger.warn(
					`[StateService] per-subscriber state byte budget exceeded; skipped ${subscriber.bytesDroppedInWindow} snapshot(s) in the last ${SUBSCRIBER_BYTE_WINDOW_MS}ms`,
				)
			}
			subscriber.windowStart = now
			subscriber.bytesInWindow = 0
			subscriber.bytesDroppedInWindow = 0
		}
		// Always allow the first push of a window so one large snapshot can't wedge the stream.
		if (subscriber.bytesInWindow > 0 && subscriber.bytesInWindow + sizeBytes > SUBSCRIBER_BYTE_BUDGET_BYTES) {
			subscriber.bytesDroppedInWindow++
			droppedForBudget++
			// Hold on to the newest snapshot: the view is owed it as soon as the window
			// rolls over. Without this the client stays stale until the next state change,
			// which during a busy turn is what makes the UI look frozen.
			subscriber.owed = (subscriber.viewId && viewSnapshots.get(subscriber.viewId)) || snapshot
			scheduleTrailingFlush(subscriber.windowStart + SUBSCRIBER_BYTE_WINDOW_MS - now)
			continue
		}
		subscriber.bytesInWindow += sizeBytes
		subscriber.queue.push((subscriber.viewId && viewSnapshots.get(subscriber.viewId)) || snapshot)
	}

	if (coalesced > 0) {
		telemetryService.captureStatePushEvent("coalesced", coalesced)
	}
	if (droppedForBudget > 0) {
		telemetryService.captureStatePushEvent("dropped", droppedForBudget)
	}

	resolveWaiters(waiters)
}

let trailingTimer: NodeJS.Timeout | undefined

/** Arms the trailing flush for the subscribers whose byte budget ran out. */
function scheduleTrailingFlush(delayMs: number): void {
	if (trailingTimer) {
		return
	}
	trailingTimer = setTimeout(
		() => {
			trailingTimer = undefined
			flushOwedSnapshots()
		},
		Math.max(delayMs, 0),
	)
	trailingTimer.unref?.()
}

/**
 * Deliver the snapshot each starved subscriber is owed once its window rolls over.
 * The snapshot is the newest one at the time it was shed, so a view that missed a
 * burst converges as soon as its budget refills instead of waiting for the next
 * state change.
 */
function flushOwedSnapshots(): void {
	const now = Date.now()
	let nextDue = Number.POSITIVE_INFINITY
	for (const subscriber of subscribers.values()) {
		if (!subscriber.owed) {
			continue
		}
		const dueAt = subscriber.windowStart + SUBSCRIBER_BYTE_WINDOW_MS
		if (now < dueAt) {
			nextDue = Math.min(nextDue, dueAt)
			continue
		}
		const snapshot = subscriber.owed
		subscriber.owed = undefined
		subscriber.windowStart = now
		subscriber.bytesInWindow = Buffer.byteLength(snapshot.stateJson)
		subscriber.bytesDroppedInWindow = 0
		subscriber.queue.push(snapshot)
	}
	if (nextDue !== Number.POSITIVE_INFINITY) {
		scheduleTrailingFlush(nextDue - now)
	}
}

/**
 * Builds the state snapshot for one view (an editor-tab panel), with the
 * controller bound to that view so the task, turn state, transcript and
 * settings overlay are the conversation that view shows.
 */
async function buildViewSnapshot(viewId: string): Promise<StateSnapshot | undefined> {
	const controller = stateController
	if (!controller) {
		return undefined
	}
	try {
		const state = await controller.runInView(viewId, () => controller.getStateToPostToWebview())
		return buildStateEnvelope(state)
	} catch (error) {
		Logger.error("[StateService] Error building the state of a view:", error)
		return undefined
	}
}

function removeSubscriber(stream: StreamingResponseHandler<State>): void {
	const subscriber = subscribers.get(stream)
	if (subscriber) {
		subscriber.queue.close()
		subscribers.delete(stream)
	}
}

/** Test helper: drop all subscribers and pending timers/state. */
export function resetStateSubscriptionsForTests(): void {
	for (const subscriber of subscribers.values()) {
		subscriber.queue.close()
	}
	subscribers.clear()
	stateController = undefined
	stateUpdateListeners.clear()
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = undefined
	}
	if (trailingTimer) {
		clearTimeout(trailingTimer)
		trailingTimer = undefined
	}
	const waiters = flushWaiters
	flushWaiters = []
	resolveWaiters(waiters)
	latestState = undefined
	heapPressureBackoffUntil = 0
	lastHeapPressureLog = 0
}

/** Test helper: number of live state subscriptions. */
export function stateSubscriptionCount(): number {
	return subscribers.size
}

function recordSnapshotTelemetry(snapshot: StateSnapshot): number {
	const sizeBytes = Buffer.byteLength(snapshot.stateJson, "utf8")
	telemetryService.captureGrpcResponseSize(sizeBytes, "cline.StateService", "subscribeToState")
	if (snapshot.messagesOmitted) {
		telemetryService.captureStatePushEvent("omitted_messages")
	}
	return sizeBytes
}
