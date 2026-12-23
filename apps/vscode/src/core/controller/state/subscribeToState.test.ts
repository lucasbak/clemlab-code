import type { State } from "@shared/proto/cline/state"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../index"

// Lightweight stand-in for the gRPC request registry: importing the real
// `../grpc-handler` pulls in the generated protobus service map (and with it
// the whole extension surface), which is irrelevant to this unit.
const registry = vi.hoisted(() => {
	const cleanups = new Map<string, () => void>()
	return {
		cleanups,
		registerRequest: (requestId: string, cleanup: () => void) => {
			cleanups.set(requestId, cleanup)
		},
		cancelRequest: (requestId: string) => {
			const cleanup = cleanups.get(requestId)
			if (!cleanup) {
				return false
			}
			cleanup()
			cleanups.delete(requestId)
			return true
		},
	}
})
vi.mock("../grpc-handler", () => ({ getRequestRegistry: () => registry }))

const telemetry = vi.hoisted(() => ({
	captureGrpcResponseSize: vi.fn(),
	captureStatePushEvent: vi.fn(),
}))
vi.mock("@/services/telemetry", () => ({ telemetryService: telemetry }))

import v8 from "node:v8"
import {
	isHeapUnderPressure,
	resetStateSubscriptionsForTests,
	sendStateUpdate,
	stateSubscriptionCount,
	subscribeToState,
} from "./subscribeToState"

type Deferred = {
	promise: Promise<void>
	resolve: () => void
	reject: (error: unknown) => void
}

function deferred(): Deferred {
	let resolve!: () => void
	let reject!: (error: unknown) => void
	const promise = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

type StreamCall = {
	payload: { stateJson: string; messagesOmitted?: boolean; messageCount?: number; messagesEpoch?: number }
	deferred: Deferred
}

/**
 * Fake StreamingResponseHandler<State>. By default the first call (the initial
 * snapshot) resolves immediately so `subscribeToState` can complete; later calls
 * stay pending until the test settles them. Tracks the peak number of sends in
 * flight so tests can assert the backpressure invariant (<= 1).
 */
function createStream({ resolveInitial = true }: { resolveInitial?: boolean } = {}) {
	const calls: StreamCall[] = []
	let inFlight = 0
	let maxInFlight = 0
	const handler = vi.fn((payload: StreamCall["payload"]) => {
		const d = deferred()
		calls.push({ payload, deferred: d })
		inFlight++
		maxInFlight = Math.max(maxInFlight, inFlight)
		const done = () => {
			inFlight--
		}
		if (resolveInitial && calls.length === 1) {
			done()
			d.resolve()
		} else {
			void d.promise.then(done, done)
		}
		return d.promise
	})
	return {
		handler,
		calls,
		get maxInFlight() {
			return maxInFlight
		},
		get inFlight() {
			return inFlight
		},
	}
}

function createController(state: unknown = { version: "test" }) {
	const controller = {
		getStateToPostToWebview: vi.fn(async () => state),
	}
	return controller as unknown as Controller & { getStateToPostToWebview: ReturnType<typeof vi.fn> }
}

async function subscribe(controller: Controller, stream: ReturnType<typeof createStream>["handler"], requestId?: string) {
	await subscribeToState(controller, {} as any, stream as any, requestId)
}

/** Drain microtasks so a settled send's continuation runs. */
async function settle() {
	await vi.advanceTimersByTimeAsync(0)
}

describe("subscribeToState / sendStateUpdate", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		resetStateSubscriptionsForTests()
		registry.cleanups.clear()
		telemetry.captureGrpcResponseSize.mockClear()
		telemetry.captureStatePushEvent.mockClear()
	})

	afterEach(() => {
		resetStateSubscriptionsForTests()
		vi.restoreAllMocks()
		vi.useRealTimers()
	})

	it("sends the initial state immediately on subscribe", async () => {
		const controller = createController({ version: "1.0.0" })
		const stream = createStream()

		await subscribe(controller, stream.handler)

		expect(stream.handler).toHaveBeenCalledTimes(1)
		expect(JSON.parse(stream.calls[0].payload.stateJson)).toEqual({ version: "1.0.0" })
		expect(stateSubscriptionCount()).toBe(1)
		expect(telemetry.captureGrpcResponseSize).toHaveBeenCalled()
	})

	it("delivers the owed snapshot as soon as the byte-budget window rolls over", async () => {
		// A burst that spends the window's budget must not leave the view stale until some
		// future state change: the newest shed snapshot is delivered when the window resets.
		const controller = createController({ version: "start" })
		const stream = createStream()
		await subscribe(controller, stream.handler)

		// First push of the window is always allowed, and it alone exceeds the budget.
		const huge = sendStateUpdate({ version: "huge", blob: "x".repeat(5 * 1024 * 1024) } as any)
		await vi.advanceTimersByTimeAsync(500)
		await huge
		const afterHuge = stream.calls.length

		// This one is shed, and no further state change ever arrives.
		const shed = sendStateUpdate({ version: "latest" } as any)
		await vi.advanceTimersByTimeAsync(500)
		await shed
		await settle()
		expect(stream.calls.length).toBe(afterHuge)

		// When the window rolls over the owed snapshot is pushed without any new update.
		await vi.advanceTimersByTimeAsync(10_000)
		await settle()
		expect(JSON.parse(stream.calls.at(-1)?.payload.stateJson ?? "{}")).toEqual({ version: "latest" })
	})

	it("pushes a view-bound subscriber the snapshot of its own conversation", async () => {
		// The default view (the sidebar, remote devices) is pushed the state handed to
		// sendStateUpdate; a view-bound subscriber — an editor-tab panel — gets a
		// snapshot built with the controller bound to that view, so the two views can
		// show two different conversations at once.
		let currentView: string | undefined
		const controller = {
			getStateToPostToWebview: vi.fn(async () => ({ version: currentView ?? "sidebar" })),
			currentViewId: vi.fn(() => currentView),
			runInView: vi.fn((viewId: string, fn: () => unknown) => {
				const previous = currentView
				currentView = viewId
				const result = fn()
				if (result && typeof (result as Promise<unknown>).then === "function") {
					return (result as Promise<unknown>).finally(() => {
						currentView = previous
					})
				}
				currentView = previous
				return result
			}),
		}
		const sidebar = createStream()
		const panel = createStream()
		await subscribe(controller as never, sidebar.handler)
		currentView = "panel-1"
		await subscribe(controller as never, panel.handler)
		currentView = undefined

		const delivered = sendStateUpdate({ version: "sidebar" } as any)
		await vi.advanceTimersByTimeAsync(500)
		await delivered
		await settle()

		expect(JSON.parse(sidebar.calls.at(-1)?.payload.stateJson ?? "{}")).toEqual({ version: "sidebar" })
		expect(JSON.parse(panel.calls.at(-1)?.payload.stateJson ?? "{}")).toEqual({ version: "panel-1" })
		expect(controller.runInView).toHaveBeenCalledWith("panel-1", expect.any(Function))
	})

	it("coalesces 50 rapid updates into a single send carrying the newest state", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		const pending: Promise<void>[] = []
		for (let i = 0; i < 50; i++) {
			pending.push(sendStateUpdate({ n: i } as any))
		}

		// Nothing has been flushed yet: the coalescing window is still open.
		expect(stream.handler).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(150)

		// Initial snapshot + exactly one coalesced update.
		expect(stream.handler).toHaveBeenCalledTimes(2)
		expect(JSON.parse(stream.calls[1].payload.stateJson)).toEqual({ n: 49 })
		// All 50 callers were released by the single flush.
		await expect(Promise.all(pending)).resolves.toBeDefined()
		stream.calls[1].deferred.resolve()
	})

	it("keeps at most one send in flight and flushes the newest snapshot once it settles", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		void sendStateUpdate({ n: 1 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)
		const first = stream.calls[1]
		expect(JSON.parse(first.payload.stateJson)).toEqual({ n: 1 })

		// While the first send is still pending, more updates must not start a send.
		void sendStateUpdate({ n: 2 } as any)
		await vi.advanceTimersByTimeAsync(150)
		void sendStateUpdate({ n: 3 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)

		// Once it settles, exactly one send follows — with the newest snapshot.
		first.deferred.resolve()
		await settle()
		expect(stream.handler).toHaveBeenCalledTimes(3)
		expect(JSON.parse(stream.calls[2].payload.stateJson)).toEqual({ n: 3 })
		stream.calls[2].deferred.resolve()
		await settle()
		expect(stream.handler).toHaveBeenCalledTimes(3)
	})

	it("abandons a hung send after the watchdog and retries with the latest snapshot", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		void sendStateUpdate({ n: 1 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)
		const hung = stream.calls[1]

		// A newer snapshot arrives while the first send is still pending.
		void sendStateUpdate({ n: 2 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)

		// Watchdog fires after SEND_TIMEOUT_MS (5s): the hung send is abandoned and
		// the pending newest snapshot is sent.
		await vi.advanceTimersByTimeAsync(5_000)
		expect(stream.handler).toHaveBeenCalledTimes(3)
		expect(JSON.parse(stream.calls[2].payload.stateJson)).toEqual({ n: 2 })

		// The abandoned send finally settling must not trigger another send.
		hung.deferred.resolve()
		await settle()
		expect(stream.handler).toHaveBeenCalledTimes(3)
		stream.calls[2].deferred.resolve()
	})

	it("evicts a subscriber whose send rejects", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)
		expect(stateSubscriptionCount()).toBe(1)

		void sendStateUpdate({ n: 1 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)

		stream.calls[1].deferred.reject(new Error("webview disposed"))
		await settle()

		expect(stateSubscriptionCount()).toBe(0)

		// No further sends to the evicted subscriber.
		void sendStateUpdate({ n: 2 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)
	})

	it("stops delivering after the subscription is cancelled through the request registry", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler, "req-1")
		expect(stateSubscriptionCount()).toBe(1)

		expect(registry.cancelRequest("req-1")).toBe(true)
		expect(stateSubscriptionCount()).toBe(0)

		void sendStateUpdate({ n: 1 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(1)
	})

	it("does not register a subscriber when the initial state cannot be built", async () => {
		const controller = {
			getStateToPostToWebview: vi.fn(async () => {
				throw new Error("boom")
			}),
		} as unknown as Controller
		const stream = createStream()

		await subscribe(controller, stream.handler)

		expect(stream.handler).not.toHaveBeenCalled()
		expect(stateSubscriptionCount()).toBe(0)
	})

	it("keeps the wire payload compatible with the State protobuf shape", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		const payload: Partial<State> = stream.calls[0].payload
		expect(typeof payload.stateJson).toBe("string")
		expect(payload.messagesOmitted).toBe(false)
		expect(payload.messageCount).toBe(0)
		expect(payload.messagesEpoch).toBe(0)
	})

	it("never has more than one send in flight across 500 rapid pushes to a slow stream", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		// 500 updates while the subscriber's stream is slow to settle.
		for (let i = 0; i < 500; i++) {
			void sendStateUpdate({ n: i } as any)
		}
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(2)
		expect(JSON.parse(stream.calls[1].payload.stateJson)).toEqual({ n: 499 })
		expect(stream.maxInFlight).toBe(1)

		// Drain: each settlement may release at most one more send.
		for (let round = 0; round < 5; round++) {
			const pendingCall = stream.calls[stream.calls.length - 1]
			pendingCall.deferred.resolve()
			await settle()
			expect(stream.maxInFlight).toBe(1)
		}
		expect(stream.inFlight).toBeLessThanOrEqual(1)
	})

	it("omits the transcript from the pushed snapshot for a 5000-message task", async () => {
		const messages = Array.from({ length: 5_000 }, (_, i) => ({
			ts: i + 1,
			type: "say",
			say: "text",
			text: "x".repeat(500),
			seq: i + 1,
			epoch: 3,
		}))
		const controller = createController({ version: "1.0.0", clineMessages: messages, epoch: 3 })
		const stream = createStream()

		await subscribe(controller, stream.handler)

		const payload = stream.calls[0].payload
		expect(payload.messagesOmitted).toBe(true)
		expect(payload.messageCount).toBe(5_000)
		expect(payload.messagesEpoch).toBe(3)
		expect(Buffer.byteLength(payload.stateJson, "utf8")).toBeLessThan(1_000_000)
		expect(JSON.parse(payload.stateJson).clineMessages).toEqual([])
		expect(telemetry.captureStatePushEvent).toHaveBeenCalledWith("omitted_messages")
	})
})

describe("subscribeToState guardrails", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		resetStateSubscriptionsForTests()
		telemetry.captureStatePushEvent.mockClear()
	})

	afterEach(() => {
		resetStateSubscriptionsForTests()
		vi.restoreAllMocks()
		vi.useRealTimers()
	})

	it("flags heap pressure at 70% of the V8 heap limit", () => {
		expect(isHeapUnderPressure(699, 1_000)).toBe(false)
		expect(isHeapUnderPressure(700, 1_000)).toBe(true)
		expect(isHeapUnderPressure(1_000, 0)).toBe(false)
	})

	it("defers the push while the heap is under pressure and retries after the backoff", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		const heapLimit = v8.getHeapStatistics().heap_size_limit
		const usageSpy = vi.spyOn(process, "memoryUsage").mockReturnValue({
			heapUsed: Math.floor(heapLimit * 0.9),
		} as NodeJS.MemoryUsage)

		void sendStateUpdate({ n: 1 } as any)
		await vi.advanceTimersByTimeAsync(150)

		// Deferred: nothing was serialized or sent.
		expect(stream.handler).toHaveBeenCalledTimes(1)
		expect(telemetry.captureStatePushEvent).toHaveBeenCalledWith("heap_guard")

		// Heap recovers; the deferred state is flushed after the backoff.
		usageSpy.mockRestore()
		await vi.advanceTimersByTimeAsync(1_000)
		expect(stream.handler).toHaveBeenCalledTimes(2)
		expect(JSON.parse(stream.calls[1].payload.stateJson)).toEqual({ n: 1 })
		stream.calls[1].deferred.resolve()
	})

	it("sheds pushes that exceed the per-subscriber byte budget for the rest of the window", async () => {
		const controller = createController()
		const stream = createStream()
		await subscribe(controller, stream.handler)

		const big = "x".repeat(700_000)
		let sends = 1 // initial snapshot
		for (let i = 0; i < 7; i++) {
			void sendStateUpdate({ blob: big, n: i } as any)
			await vi.advanceTimersByTimeAsync(150)
			// Settle whatever was sent so the queue is free for the next push.
			const last = stream.calls[stream.calls.length - 1]
			if (stream.calls.length > sends) {
				sends = stream.calls.length
				last.deferred.resolve()
				await settle()
			}
		}

		// 4 MiB budget with ~700 KB snapshots: 5 snapshots fit, the rest are shed.
		expect(stream.handler).toHaveBeenCalledTimes(1 + 5)
		const droppedCalls = telemetry.captureStatePushEvent.mock.calls.filter(([event]) => event === "dropped")
		expect(droppedCalls).toHaveLength(2)

		// A new window resets the budget.
		await vi.advanceTimersByTimeAsync(10_000)
		void sendStateUpdate({ blob: big, n: 99 } as any)
		await vi.advanceTimersByTimeAsync(150)
		expect(stream.handler).toHaveBeenCalledTimes(1 + 5 + 1)
		stream.calls[stream.calls.length - 1].deferred.resolve()
	})
})
