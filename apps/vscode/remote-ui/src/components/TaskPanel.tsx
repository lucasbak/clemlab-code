import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
	agentRuns,
	autoApprovalChips,
	type ClineMessage,
	decideTranscriptCompleteness,
	type ExtensionState,
	emptyCompleteness,
	findPendingAsk,
	formatCompactCount,
	hasNothingShared,
	hasSharedFocusedConversation,
	isAgentRunning,
	isTurnRunning,
	maxMessageSeq,
	mergeFetchedMessages,
	mergeMessages,
	modelLabel,
	planForAsk,
	prependOlderMessages,
	projectName,
	prunePartials,
} from "../lib/conversation"
import { transcriptDiffTotals } from "../lib/grouping"
import { PlanActMode } from "../lib/protocol"
import {
	ensureSubscription,
	loadPushKey,
	readApnsDevice,
	registerApnsDevice,
	registerServiceWorker,
	reportSubscription,
	setAppBadge,
} from "../lib/push"
import type { RemoteClient, WelcomeInfo } from "../lib/remote-client"
import { clearSelectedConversation, loadSelectedConversation, saveSelectedConversation } from "../lib/storage"
import { splitAttachments, type UploadedFile, uploadFile } from "../lib/uploads"
import { normalizeClineMessage, normalizeClineMessages } from "../lib/wire"
import { AgentMap } from "./AgentMap"
import { Composer } from "./Composer"
import { EnvironmentPanel } from "./EnvironmentPanel"
import { OpenTaskList } from "./OpenTaskList"
import { QueuedPrompts } from "./QueuedPrompts"
import type { RowActions } from "./rows/actions"
import { TaskHistory } from "./TaskHistory"
import { Transcript } from "./Transcript"

interface TaskPanelProps {
	client: RemoteClient
	welcome: WelcomeInfo
	baseUrl: string
	/** Device token, used for HTTP calls that are not RPC frames (file uploads). */
	token: string
	/** `reconnecting` while the socket is down and the app is retrying. */
	connection: "online" | "reconnecting"
	/** Platform mode (ADR-0037): relayed through the platform; the platform's own endpoints take uploads (P2b). */
	platform?: boolean
	/** The machine this platform client is driving (platform mode): where an attachment is sent (P2b, ADR-0038). */
	machineId?: string
	/** Platform mode: the platform's push prefix (`/code/app/api`, ADR-0039); `/push/key` and `/push/subscribe` hang off it. */
	pushBase?: string
	onDisconnect: () => void
}

// Page size for getTaskMessages; the host caps a single response at 2000.
const TRANSCRIPT_PAGE_SIZE = 500
// Transcript window. The replica holds the newest TRANSCRIPT_WINDOW_ROWS rows and
// pages older rows in when the transcript is scrolled to the top. The VS Code
// webview (webview-ui/src/context/ExtensionStateContext.tsx) windows with the same
// constants and the same getTaskMessages offsets, so both clients hold the same rows
// for the same scroll position.
const TRANSCRIPT_WINDOW_ROWS = 400
const TRANSCRIPT_OLDER_PAGE_ROWS = 200
// Minimum spacing between transcript polls that are not driven by new rows.
const SYNC_MIN_INTERVAL_MS = 1500
// A dropped socket is not a task error. The app shows "Reconnecting…" and the
// snapshot that follows re-drives the sync; surfacing the reason in the error
// banner left "heartbeat timeout" on screen after the app had already
// reconnected, because only an action or the Dismiss button clears that banner.
const TRANSPORT_DROP = /not connected|connection closed|disconnected|heartbeat timeout/i
// Reconciliation cadence while the tab is visible. Snapshots only tell us the
// message COUNT, so an in-place finalization (partial → final, same count) or a
// message edited while the tab was suspended would otherwise never be refetched.
// A delta that finds nothing is a cheap empty response.
const RECONCILE_INTERVAL_MS = 5000
// A sync that has held the single-flight lock this long is treated as wedged and
// taken over. Requests now time out (RemoteClient.requestTimeoutMs), so this is
// the second line of defence: while the lock was held, every snapshot and every
// reconcile only set `rerun` and returned, so a stuck sync froze the transcript
// for the life of the page.
const SYNC_LOCK_TIMEOUT_MS = 30_000
// A stream that errors is re-subscribed after this delay. The client only
// re-subscribes on reconnect, and a healthy socket never reconnects — so a host
// that drops a subscription (its registry entry cancelled by a dying socket, a
// handler that threw) left the app rendering stale state for good.
const RESUBSCRIBE_DELAY_MS = 2000
// No snapshot for this long while the tab is visible means the state stream is
// not delivering; the next time the tab comes back we re-subscribe instead of
// waiting for a reconnect that may never happen. Only checked on visibility
// change, never on a timer: a quiet conversation legitimately sends nothing.
const STATE_STALE_MS = 60_000

function numberOr(...values: unknown[]): number {
	for (const value of values) {
		if (typeof value === "number" && Number.isFinite(value)) {
			return value
		}
	}
	return 0
}

export function TaskPanel({
	client,
	welcome,
	baseUrl,
	token,
	connection,
	platform,
	machineId,
	pushBase,
	onDisconnect,
}: TaskPanelProps) {
	const [state, setState] = useState<ExtensionState | null>(null)
	const [partials, setPartials] = useState<Record<number, ClineMessage>>({})
	const [transcript, setTranscript] = useState<ClineMessage[]>([])
	const [error, setError] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const [sidebarOpen, setSidebarOpen] = useState(false)
	const [envOpen, setEnvOpen] = useState(false)
	const [agentsOpen, setAgentsOpen] = useState(false)
	const [historyQuery, setHistoryQuery] = useState("")
	const [searchOpen, setSearchOpen] = useState(false)
	const [incomplete, setIncomplete] = useState<{ have: number; want: number } | null>(null)
	// A new tab is drafted locally: until its first send lands the focused tab's
	// transcript is hidden and the send creates the task with `newTab`.
	const [draftTab, setDraftTab] = useState<{ afterFocusedTabId?: string } | null>(null)
	const searchInputRef = useRef<HTMLInputElement | null>(null)

	// The search row expands in place; move focus into the input it reveals.
	useEffect(() => {
		if (searchOpen) {
			searchInputRef.current?.focus()
		}
	}, [searchOpen])

	// Transcript sync. The bridge never sends the transcript inline (see
	// src/remote/state-frame.ts): every State snapshot omits it and the transcript
	// is fetched with StateService.getTaskMessages — a full refetch when the epoch
	// moves, otherwise a delta of messages with seq > the newest seq we have.
	const transcriptRef = useRef<ClineMessage[]>([])
	const transcriptEpochRef = useRef<number | null>(null)
	// Conversation the transcript and partials above belong to (the focused tab's
	// task id). A host bumps the epoch when the view moves to another
	// conversation, but an older host does not bump it when a new tab starts one,
	// so the id is tracked too: a change forces a full refetch and drops the
	// partials of the conversation we just left.
	const conversationIdRef = useRef<string | undefined>(undefined)
	const transcriptTargetRef = useRef<{ epoch: number; messageCount: number } | null>(null)
	// The slice of the transcript held: rows [startIndex, startIndex + transcript.length).
	const windowRef = useRef({ startIndex: 0, total: 0, loadingOlder: false })
	const [windowState, setWindowState] = useState({ startIndex: 0, total: 0, loadingOlder: false })
	const publishWindow = useCallback((next: { startIndex: number; total: number; loadingOlder: boolean }) => {
		windowRef.current = next
		setWindowState(next)
	}, [])
	const transcriptSyncRef = useRef({ inFlight: false, rerun: false, forceFull: false, generation: 0, since: 0 })
	// Bumped to tear the state/partial streams down and subscribe again.
	const [streamGeneration, setStreamGeneration] = useState(0)
	const resubscribeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const lastStateFrameAtRef = useRef(0)
	const resubscribeStreams = useCallback(() => {
		if (resubscribeTimerRef.current) {
			return
		}
		resubscribeTimerRef.current = setTimeout(() => {
			resubscribeTimerRef.current = null
			lastStateFrameAtRef.current = Date.now()
			setStreamGeneration((value) => value + 1)
		}, RESUBSCRIBE_DELAY_MS)
	}, [])
	useEffect(() => {
		return () => {
			if (resubscribeTimerRef.current) {
				clearTimeout(resubscribeTimerRef.current)
				resubscribeTimerRef.current = null
			}
		}
	}, [])
	// Bookkeeping for the completeness guard: the shortfall last retried and when
	// the current one was first seen, so a persistent mismatch surfaces as a
	// banner instead of looping forever or flashing on a stale count.
	const completenessRef = useRef(emptyCompleteness())
	// The state stream pushes several snapshots per second while a turn runs, so
	// the transcript is only refetched when there is something new: a new
	// conversation (epoch), a different row count (grew, or shrank because the
	// host replaced the transcript), or — because in-place finalizations keep
	// messageCount unchanged — a slow poll while the tail is still marked partial.
	const lastSyncAtRef = useRef(0)
	// Snapshot epoch the current transcript was synced for (guards against a host
	// whose State envelope epoch differs from getTaskMessages' epoch).
	const syncedSnapshotEpochRef = useRef<number | null>(null)
	const connectionRef = useRef(connection)
	connectionRef.current = connection

	const applyTranscript = useCallback((messages: ClineMessage[]) => {
		transcriptRef.current = messages
		setTranscript(messages)
		// Every partial ever received stayed in `partials` for the whole session:
		// the host moves on to the next row but the map kept the superseded ones,
		// so a long streamed answer left hundreds of dead copies in memory and
		// `mergeMessages` walked all of them on every chunk.
		setPartials((current) => prunePartials(messages, current))
	}, [])

	const shouldSyncTranscript = useCallback(() => {
		const target = transcriptTargetRef.current
		if (!target) {
			return false
		}
		if (syncedSnapshotEpochRef.current !== target.epoch) {
			return true
		}
		if (transcriptEpochRef.current !== target.epoch) {
			return true
		}
		// Both directions: more rows means we are behind; fewer means the host
		// replaced the transcript (compaction, checkpoint restore, new session).
		// The window starts at windowRef.startIndex, so the rows held end at
		// startIndex + length — which is the transcript length only once the
		// transcript has not grown past the window.
		const have = windowRef.current.startIndex + transcriptRef.current.length
		// Only "behind" counts. Holding MORE rows than the host counts happens
		// whenever a snapshot's count lags the page that was just fetched, and
		// refetching on that churned the transcript (and, with the old equality
		// check, flashed "showing N+1 of N messages" at every frame of a turn).
		// A replaced transcript — the only case that shrinks — moves the epoch,
		// which the checks above already handle.
		if (have < target.messageCount) {
			return true
		}
		const tail = transcriptRef.current.slice(-3)
		if (!tail.some((message) => message.partial)) {
			return false
		}
		return Date.now() - lastSyncAtRef.current >= SYNC_MIN_INTERVAL_MS
	}, [])

	const syncTranscript = useCallback(
		async (forceFull = false) => {
			const sync = transcriptSyncRef.current
			if (sync.inFlight) {
				// Held too long: take the lock over rather than wait forever. The
				// generation bump makes the older loop drop what it was holding
				// instead of writing a stale page over the newer one.
				if (Date.now() - sync.since < SYNC_LOCK_TIMEOUT_MS) {
					sync.rerun = true
					sync.forceFull = sync.forceFull || forceFull
					return
				}
				sync.inFlight = false
			}
			const generation = ++sync.generation
			sync.inFlight = true
			sync.since = Date.now()
			sync.forceFull = forceFull
			try {
				do {
					sync.rerun = false
					if (sync.generation !== generation) {
						break
					}
					const target = transcriptTargetRef.current
					if (!target) {
						break
					}
					lastSyncAtRef.current = Date.now()
					syncedSnapshotEpochRef.current = target.epoch
					const epochChanged = sync.forceFull || transcriptEpochRef.current !== target.epoch
					sync.forceFull = false
					const fromSeq = epochChanged ? 0 : maxMessageSeq(transcriptRef.current)
					const fetched: ClineMessage[] = []
					let epoch = target.epoch
					let offset = 0
					// On a new epoch (or a forced refetch) only the newest rows are fetched:
					// the window, not the whole transcript. Older rows are paged in by
					// loadOlderTranscript when the user scrolls to the top.
					let total = windowRef.current.total
					let startIndex = windowRef.current.startIndex
					if (epochChanged) {
						total = target.messageCount
						startIndex = Math.max(0, total - TRANSCRIPT_WINDOW_ROWS)
						offset = startIndex
					}
					let windowAnchored = false
					for (;;) {
						const response = await client.request("cline.StateService", "getTaskMessages", {
							fromSeq,
							limit: epochChanged ? TRANSCRIPT_WINDOW_ROWS : TRANSCRIPT_PAGE_SIZE,
							offset,
						})
						if (typeof response?.epoch === "number" && response.epoch > 0) {
							epoch = response.epoch
						}
						if (typeof response?.messageCount === "number" && response.messageCount > 0) {
							if (epochChanged && response.messageCount !== total) {
								// The transcript grew (or was replaced) between the snapshot and
								// this fetch: re-anchor the window on the newest rows rather than
								// keep a page that stops short of the tail (or starts past it).
								total = response.messageCount
								const anchored = Math.max(0, total - TRANSCRIPT_WINDOW_ROWS)
								if (!windowAnchored && anchored !== startIndex) {
									windowAnchored = true
									startIndex = anchored
									offset = anchored
									fetched.length = 0
									continue
								}
							} else {
								total = Math.max(total, response.messageCount)
							}
						}
						// The bridge JSON-stringifies proto messages, so enums arrive as
						// numbers (`say: 10` for COMMAND_SAY); decode before they reach the rows.
						const page = normalizeClineMessages(response?.messages)
						fetched.push(...page)
						if (!response?.hasMore || page.length === 0) {
							break
						}
						offset += page.length
					}
					if (sync.generation !== generation) {
						// A newer sync took the lock over while this page was in
						// flight: its result is at least as fresh as ours.
						break
					}
					if (epochChanged) {
						applyTranscript(fetched)
					} else if (fetched.length > 0) {
						applyTranscript(mergeFetchedMessages(transcriptRef.current, fetched))
					}
					transcriptEpochRef.current = epoch
					publishWindow({
						startIndex,
						total: Math.max(total, startIndex + transcriptRef.current.length),
						loadingOlder: false,
					})

					// Completeness guard: a delta can miss messages when the seq stamps are
					// not contiguous yet, and a replaced transcript can leave us with rows
					// the host no longer has. Retry once with a full refetch, then tell the
					// user if the gap is still there instead of silently showing a partial
					// conversation.
					const want = target.messageCount
					// Rows held end at startIndex + length; that is the whole transcript only
					// when the window reaches back to the first row.
					const have = windowRef.current.startIndex + transcriptRef.current.length
					const decision = decideTranscriptCompleteness(completenessRef.current, {
						epoch,
						want,
						have,
						now: Date.now(),
					})
					if (decision.retry) {
						sync.forceFull = true
						sync.rerun = true
						continue
					}
					setIncomplete(decision.incomplete)
				} while (sync.rerun)
			} catch (err) {
				// A dropped socket is not a transcript error: the app reconnects and the
				// snapshot that follows re-drives the sync.
				const message = err instanceof Error ? err.message : String(err)
				if (!TRANSPORT_DROP.test(message)) {
					setError(message)
				}
			} finally {
				if (sync.generation === generation) {
					sync.inFlight = false
					sync.since = 0
				}
			}
		},
		[applyTranscript, client, publishWindow],
	)

	/**
	 * Page the previous rows of the transcript into the replica. Driven by the
	 * transcript scrolling to the top — there is no button: reaching the top edge
	 * is the gesture, and the rows are prepended so the viewport stays where the
	 * user was reading.
	 */
	const loadOlderTranscript = useCallback(async () => {
		const window = windowRef.current
		if (window.loadingOlder || window.startIndex <= 0) {
			return
		}
		const epoch = transcriptEpochRef.current ?? 0
		publishWindow({ ...window, loadingOlder: true })
		try {
			const offset = Math.max(0, window.startIndex - TRANSCRIPT_OLDER_PAGE_ROWS)
			const limit = window.startIndex - offset
			const response = await client.request("cline.StateService", "getTaskMessages", { fromSeq: 0, limit, offset })
			if (typeof response?.epoch === "number" && response.epoch > 0 && response.epoch < epoch) {
				// The conversation moved on while this page was in flight; drop it.
				publishWindow({ ...windowRef.current, loadingOlder: false })
				return
			}
			const older = normalizeClineMessages(response?.messages)
			if (older.length > 0) {
				applyTranscript(prependOlderMessages(transcriptRef.current, older))
			}
			publishWindow({
				startIndex: offset,
				total: Math.max(window.total, numberOr(response?.messageCount, 0)),
				loadingOlder: false,
			})
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			if (!TRANSPORT_DROP.test(message)) {
				setError(message)
			}
			publishWindow({ ...windowRef.current, loadingOlder: false })
		}
	}, [applyTranscript, client, publishWindow])

	// The bridge forwards straight into the same ProtoBus handlers the sidebar
	// uses, so subscribing here yields the identical state and partial messages.
	useEffect(() => {
		// A new client means the transport reconnected (iOS suspended the tab, the
		// host restarted, …). Whatever we hold may be stale — including messages
		// that were finalized in place, which do not change the message count — so
		// the first snapshot after a reconnect forces a full refetch. The error
		// banner is dropped too: whatever went wrong belonged to the dead socket.
		transcriptEpochRef.current = null
		syncedSnapshotEpochRef.current = null
		completenessRef.current = emptyCompleteness()
		lastStateFrameAtRef.current = Date.now()
		setError(null)
		const cancelState = client.stream(
			"cline.StateService",
			"subscribeToState",
			{},
			{
				onMessage: (message: any) => {
					const json = message?.stateJson ?? message?.state_json
					if (typeof json !== "string") {
						return
					}
					lastStateFrameAtRef.current = Date.now()
					let parsed: ExtensionState
					try {
						parsed = JSON.parse(json) as ExtensionState
					} catch {
						return // ignore malformed snapshot
					}
					const messagesOmitted = message?.messagesOmitted === true || parsed.messagesOmitted === true
					const snapshotEpoch = numberOr(message?.messagesEpoch, parsed.epoch, 0)
					const conversationId = parsed.currentTaskItem?.id
					if (conversationIdRef.current !== conversationId) {
						// The focused conversation changed: everything held belongs to the
						// one we just left. Forget its epoch (so the next sync refetches
						// the transcript from scratch and replaces it instead of merging
						// two conversations' rows) and drop its partials.
						conversationIdRef.current = conversationId
						transcriptEpochRef.current = null
						syncedSnapshotEpochRef.current = null
						completenessRef.current = emptyCompleteness()
						setPartials((current) => (Object.keys(current).length === 0 ? current : {}))
					}
					if (!hasSharedFocusedConversation(parsed)) {
						// Nothing about the focused conversation reaches this device: drop
						// the transcript held for it and stop fetching. A shared
						// conversation brings its own epoch and refetches from scratch.
						transcriptTargetRef.current = null
						transcriptEpochRef.current = null
						syncedSnapshotEpochRef.current = null
						completenessRef.current = emptyCompleteness()
						if (transcriptRef.current.length > 0) {
							applyTranscript([])
						}
						setPartials((current) => (Object.keys(current).length === 0 ? current : {}))
						setIncomplete(null)
					} else if (messagesOmitted) {
						if (transcriptEpochRef.current !== null && transcriptEpochRef.current !== snapshotEpoch) {
							// New conversation: partials from the old one are meaningless.
							setPartials({})
							setIncomplete(null)
						}
						transcriptTargetRef.current = {
							epoch: snapshotEpoch,
							messageCount: numberOr(message?.messageCount, parsed.messageCount, 0),
						}
						if (shouldSyncTranscript()) {
							void syncTranscript()
						}
					} else {
						// Snapshot carried the transcript inline (should not happen over the
						// bridge, but stay correct if it does).
						const inline = normalizeClineMessages(parsed.clineMessages)
						if (transcriptEpochRef.current !== snapshotEpoch) {
							applyTranscript(inline)
							setPartials({})
						} else if (inline.length > 0) {
							applyTranscript(mergeFetchedMessages(transcriptRef.current, inline))
						}
						transcriptEpochRef.current = snapshotEpoch
					}
					setState({ ...parsed, clineMessages: undefined })
				},
				onError: (err) => {
					// A transport drop is reported by the app as "Reconnecting…", not as a
					// task error; the next client re-subscribes these streams. Anything
					// else killed this subscription while the socket stayed healthy, so
					// subscribe again or the app would render stale state forever.
					if (!TRANSPORT_DROP.test(err.message)) {
						setError(err.message)
						resubscribeStreams()
					}
				},
			},
		)
		const cancelPartial = client.stream(
			"cline.UiService",
			"subscribeToPartialMessage",
			{},
			{
				onMessage: (message: any) => {
					if (typeof message?.ts !== "number") {
						return
					}
					const partial = normalizeClineMessage(message)
					setPartials((current) => ({ ...current, [partial.ts]: partial }))
				},
				onError: (err) => {
					// A transport drop is reported by the app as "Reconnecting…", not as a
					// task error; the next client re-subscribes these streams. Anything
					// else killed this subscription while the socket stayed healthy, so
					// subscribe again or the app would render stale state forever.
					if (!TRANSPORT_DROP.test(err.message)) {
						setError(err.message)
						resubscribeStreams()
					}
				},
			},
		)
		return () => {
			cancelState()
			cancelPartial()
		}
	}, [applyTranscript, client, shouldSyncTranscript, syncTranscript, streamGeneration, resubscribeStreams])

	// iOS suspends the tab without closing the socket; resync when it comes back.
	// While the tab is visible a slow reconcile keeps the replica converging even
	// when a snapshot carries the same messageCount (rows finalized in place), so
	// nothing stays missing until the next reconnect.
	useEffect(() => {
		const onVisibility = () => {
			if (document.visibilityState !== "visible") {
				return
			}
			void syncTranscript()
			// A suspended tab can come back to a subscription the host dropped
			// without ever closing the socket. If no snapshot arrived for a while,
			// subscribe again rather than keep rendering the state we fell asleep on.
			if (lastStateFrameAtRef.current > 0 && Date.now() - lastStateFrameAtRef.current > STATE_STALE_MS) {
				lastStateFrameAtRef.current = Date.now()
				setStreamGeneration((value) => value + 1)
			}
		}
		const reconcile = () => {
			if (document.visibilityState === "visible" && connectionRef.current === "online") {
				void syncTranscript()
			}
		}
		document.addEventListener("visibilitychange", onVisibility)
		const timer = setInterval(reconcile, RECONCILE_INTERVAL_MS)
		return () => {
			document.removeEventListener("visibilitychange", onVisibility)
			clearInterval(timer)
		}
	}, [syncTranscript])

	const run = useCallback(async (action: () => Promise<unknown>) => {
		setBusy(true)
		setError(null)
		try {
			await action()
		} catch (err) {
			// An action that fails because the socket dropped (Stop pressed while
			// the app was suspended, …) is reported by the app's "Reconnecting…"
			// state, not by this banner — a heartbeat drop is not a task error.
			const message = err instanceof Error ? err.message : String(err)
			if (!TRANSPORT_DROP.test(message)) {
				setError(message)
			}
		} finally {
			setBusy(false)
		}
	}, [])

	const messages = useMemo(() => mergeMessages(transcript, partials), [transcript, partials])
	const pendingAsk = useMemo(() => findPendingAsk(messages, state?.turnState), [messages, state?.turnState])

	// Web Push: register the service worker once connected and, when the user has
	// already allowed notifications, make sure the host has a current subscription
	// (iOS evicts them and browsers rotate endpoints). The first opt-in is a button
	// in the Environment panel so the permission prompt is a user gesture.
	//
	// Local mode: the bridge holds the VAPID key (it arrives in `welcome`) and takes
	// the subscription on its own listener. Platform mode (ADR-0039): the platform
	// holds both — a relayed client is given no `pushPublicKey` — and its endpoints
	// are reached with the session cookie the page already holds.
	const subscribeBase = platform ? (pushBase ?? `${baseUrl.replace(/\/+$/, "")}/code/app/api`) : baseUrl
	const subscribeToken = platform ? "" : token
	const [pushKey, setPushKey] = useState<string | undefined>(welcome.pushPublicKey)
	useEffect(() => {
		if (!platform) {
			setPushKey(welcome.pushPublicKey)
			return
		}
		let cancelled = false
		void loadPushKey(subscribeBase)
			.then((key) => {
				if (!cancelled) {
					setPushKey(key)
				}
			})
			.catch(() => undefined) // surfaced in the Environment panel when the user opens it
		return () => {
			cancelled = true
		}
	}, [platform, subscribeBase, welcome.pushPublicKey])

	useEffect(() => {
		if (!pushKey) {
			return
		}
		let cancelled = false
		void (async () => {
			const registration = await registerServiceWorker()
			if (!registration || cancelled) {
				return
			}
			if (typeof Notification === "undefined" || Notification.permission !== "granted") {
				return
			}
			try {
				const subscription = await ensureSubscription(pushKey)
				if (!cancelled) {
					await reportSubscription(subscribeBase, subscribeToken, subscription)
				}
			} catch {
				// Surfaced in the Environment panel when the user opens it.
			}
		})()
		return () => {
			cancelled = true
		}
	}, [subscribeBase, subscribeToken, pushKey])

	// The app (P2c, ADR-0041): a WKWebView has no Push API, so the shell registers for remote notifications,
	// injects the device token as `window.__clemlabApns`, and the platform notifies that device. The permission
	// prompt is the shell's; the page only says which device belongs to this human.
	useEffect(() => {
		if (!platform) {
			return
		}
		const device = readApnsDevice()
		if (!device) {
			return
		}
		void registerApnsDevice(subscribeBase, device).catch(() => undefined)
	}, [platform, subscribeBase])

	// Presence: the host suppresses notifications while the app is on screen.
	useEffect(() => {
		const report = () => client.setPresence(document.visibilityState === "visible")
		report()
		document.addEventListener("visibilitychange", report)
		return () => {
			document.removeEventListener("visibilitychange", report)
			client.setPresence(false)
		}
	}, [client])

	const activeTask = state?.currentTaskItem
	// The host only sends the conversations it shares with remote devices
	// (`openTasks`, filtered by src/remote/state-frame.ts); an older host omits
	// the field, so only an explicit empty list means "nothing shared".
	const sharedTabs = state?.openTasks
	const nothingShared = hasNothingShared(state)
	// The bridge forwards the focused conversation only while it is shared with
	// this device (src/remote/state-frame.ts drops `currentTaskItem` otherwise),
	// so a frame without one has no conversation here to see or drive.
	const focusedShared = hasSharedFocusedConversation(state)
	// Tab bar data. A tab whose session already ended is reopened from history
	// by focusTask on the host, so no special case is needed for it.
	const openTabs = sharedTabs ?? []
	const focusedTabId = openTabs.find((tab) => tab.focused)?.id
	// Nothing about the focused conversation is ours to see while it is unshared:
	// no ask bar, no badge, no status.
	const ask = focusedShared ? pendingAsk : null

	// Icon badge on the installed app while the agent is blocked on an ask.
	useEffect(() => {
		setAppBadge(ask ? 1 : 0)
	}, [ask])

	const plan = useMemo(() => (ask ? planForAsk(ask.ask) : null), [ask])
	const history = state?.taskHistory ?? []
	const runs = useMemo(() => agentRuns(state, messages), [state, messages])
	const diffTotals = useMemo(() => transcriptDiffTotals(messages), [messages])
	const runningAgents = runs.filter((item) => isAgentRunning(item.status)).length
	const taskRunning = focusedShared && isTurnRunning(state, messages, Boolean(activeTask))
	const approvalChips = autoApprovalChips(state)
	const project = projectName(activeTask?.cwdOnTaskInitialization)
	// `nothingShared` implies `!focusedShared`, so one branch covers both.
	const status = !focusedShared
		? "Not shared"
		: pendingAsk
			? "Needs you"
			: taskRunning
				? "Working"
				: activeTask
					? "Idle"
					: "No task"

	// Attachments are uploaded to the host (where the extension runs) and then
	// referenced by absolute path / data URL in the RPC that carries the prompt.
	// A platform client (ADR-0038) has no path to the host's listener: it posts to
	// the dashboard's own `/code/app/upload`, which adds the session's credential
	// and has the platform carry the bytes down the tunnel to the same host path.
	const httpBase = platform ? `${baseUrl.replace(/\/+$/, "")}/code/app` : baseUrl
	const uploadAttachment = useCallback(
		(file: File) => uploadFile(httpBase, token, file, platform ? machineId : undefined),
		[httpBase, token, platform, machineId],
	)

	const respond = useCallback(
		(
			responseType: "yesButtonClicked" | "noButtonClicked" | "messageResponse",
			text = "",
			attachments: UploadedFile[] = [],
		) => {
			const { files, images } = splitAttachments(attachments)
			return run(() =>
				client.request("cline.TaskService", "askResponse", {
					responseType,
					text,
					images,
					files,
				}),
			)
		},
		[client, run],
	)

	const handleSubmitText = useCallback(
		(text: string, attachments: UploadedFile[] = []) => {
			// A drafted tab starts a new conversation; so does a host with nothing
			// shared — or with a focused conversation that is not ours to answer
			// into — because the focused conversation is not shared with us.
			const startsNewTab = draftTab !== null || !focusedShared
			if (!startsNewTab && (pendingAsk || activeTask)) {
				void respond("messageResponse", text, attachments)
				return
			}
			const { files, images } = splitAttachments(attachments)
			// A drafted tab starts its task in a new tab so the focused tab keeps
			// running in the background.
			void run(() =>
				client.request("cline.TaskService", "newTask", {
					text,
					images,
					files,
					...(startsNewTab ? { newTab: true } : {}),
				}),
			)
		},
		[activeTask, client, draftTab, focusedShared, pendingAsk, respond, run],
	)

	const toggleMode = useCallback(() => {
		const nextMode = state?.mode === "plan" ? PlanActMode.ACT : PlanActMode.PLAN
		void run(() => client.request("cline.StateService", "togglePlanActModeProto", { mode: nextMode }))
	}, [client, run, state?.mode])

	const stopTask = useCallback(() => {
		void run(async () => {
			// Stopping a task that has a background terminal command cancels that
			// command first, as the sidebar's cancel does: otherwise it keeps
			// running on the host after the task is gone.
			if (state?.backgroundCommandRunning) {
				await client.request("cline.TaskService", "cancelBackgroundCommand", {})
			}
			await client.request("cline.TaskService", "cancelTask", {})
		})
	}, [client, run, state?.backgroundCommandRunning])

	const proceedWhileRunning = useCallback(() => {
		void run(() => client.request("cline.TaskService", "proceedWhileRunningCommand", {}))
	}, [client, run])

	// The footer button and the inline "Run in background" pill on the running
	// command row both detach the same foreground command; neither is offered
	// when the focused conversation is not waiting on one.
	const foregroundCommandRunning = focusedShared && Boolean(state?.foregroundCommandRunning)

	const cancelQueued = useCallback(
		(id: string) => {
			void run(() => client.request("cline.TaskService", "cancelQueuedPrompt", { value: id }))
		},
		[client, run],
	)

	const openTask = useCallback(
		(id: string) => {
			setSidebarOpen(false)
			setDraftTab(null)
			void run(() => client.request("cline.TaskService", "showTaskWithId", { value: id }))
		},
		[client, run],
	)

	const startNewTask = useCallback(() => {
		setSidebarOpen(false)
		if (!focusedShared) {
			// `clearTask` acts on the focused conversation, which is not shared:
			// draft a new tab instead. The task it starts is shared with us.
			setDraftTab({ afterFocusedTabId: focusedTabId })
			return
		}
		void run(() => client.request("cline.TaskService", "clearTask", {}))
	}, [client, focusedShared, focusedTabId, run])

	// Tab bar actions.
	useEffect(() => {
		// The first send focuses the new conversation, or the user switched tabs:
		// either way the draft is over. A frame that carries no focused tab (the
		// host is mid-switch) is not a switch — clearing the draft on it would
		// silently turn the next send into a message for the conversation the
		// draft was started away from.
		if (!draftTab || focusedTabId === undefined || draftTab.afterFocusedTabId === undefined) {
			return
		}
		if (focusedTabId !== draftTab.afterFocusedTabId) {
			setDraftTab(null)
		}
	}, [draftTab, focusedTabId])
	const focusTab = useCallback(
		(id: string) => {
			setDraftTab(null)
			saveSelectedConversation(id)
			void run(() => client.request("cline.TaskService", "focusTask", { value: id }))
		},
		[client, run],
	)
	// Each device has its own view on the host, so the conversation it is looking
	// at is its own choice — remembered here and re-selected after a reconnect or
	// a page reload, instead of drifting to whatever the host focused.
	const restoredForRef = useRef<RemoteClient | null>(null)
	// The conversation this device asked the host to show, until the host confirms
	// it: the frame that arrives first still shows the host's default, and must not
	// overwrite the remembered choice before the restore lands.
	const pendingRestoreRef = useRef<string | null>(null)
	useEffect(() => {
		const tabs = state?.openTasks ?? []
		if (tabs.length === 0) {
			return
		}
		const remembered = loadSelectedConversation()
		if (remembered && !tabs.some((tab) => tab.id === remembered)) {
			// The conversation was closed or un-shared on the host: forget it so the
			// host's default (its focused shared conversation) stands.
			clearSelectedConversation()
		}
		if (restoredForRef.current === client) {
			return
		}
		restoredForRef.current = client
		if (!remembered || tabs.some((tab) => tab.id === remembered && tab.focused)) {
			return
		}
		pendingRestoreRef.current = remembered
		void run(() => client.request("cline.TaskService", "focusTask", { value: remembered })).finally(() => {
			pendingRestoreRef.current = null
		})
	}, [client, run, state?.openTasks])
	// Remember the conversation this device is showing, so the next connection
	// comes back to it.
	useEffect(() => {
		const focused = state?.openTasks?.find((tab) => tab.focused)?.id
		if (focused && !pendingRestoreRef.current) {
			saveSelectedConversation(focused)
		}
	}, [state?.openTasks])
	const closeTab = useCallback(
		(id: string) => {
			void run(() => client.request("cline.TaskService", "closeTask", { value: id }))
		},
		[client, run],
	)
	const startNewTab = useCallback(() => {
		setDraftTab({ afterFocusedTabId: focusedTabId })
	}, [focusedTabId])

	const actions = useMemo<RowActions>(
		() => ({
			busy,
			onRespond: (responseType, text) => void respond(responseType, text),
			onReply: (text) => void respond("messageResponse", text),
			onOpenAgents: () => setAgentsOpen(true),
			onProceedWhileRunning: foregroundCommandRunning ? proceedWhileRunning : undefined,
		}),
		[busy, respond, foregroundCommandRunning, proceedWhileRunning],
	)

	return (
		<div className={`shell${connection === "reconnecting" ? " offline" : ""}`}>
			<aside className={`nav${sidebarOpen ? " open" : ""}`}>
				<div className="nav-top">
					<div className="brand-row">
						<span className="brand-mark">✳</span>
						<span className="brand">Clemlab Code</span>
					</div>
					<button className="nav-item" onClick={startNewTask} type="button">
						<span className="nav-icon">+</span> New task
					</button>
					{searchOpen ? (
						<label className="nav-search">
							<span className="nav-icon">⌕</span>
							<input
								aria-label="Search tasks"
								onBlur={() => {
									if (!historyQuery.trim()) {
										setSearchOpen(false)
									}
								}}
								onChange={(event) => setHistoryQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") {
										setHistoryQuery("")
										setSearchOpen(false)
									}
								}}
								placeholder="Search tasks"
								ref={searchInputRef}
								value={historyQuery}
							/>
						</label>
					) : (
						<button className="nav-item" onClick={() => setSearchOpen(true)} type="button">
							<span className="nav-icon">⌕</span> Search
						</button>
					)}
				</div>
				<div className="nav-scroll">
					{openTabs.length > 0 || draftTab !== null ? (
						<>
							<div className="recents-head">
								<span>Open</span>
								<button
									aria-label="New task"
									className="nav-conv-add"
									disabled={busy}
									onClick={startNewTab}
									title="New task"
									type="button">
									+
								</button>
							</div>
							<OpenTaskList
								busy={busy}
								draftTabOpen={draftTab !== null}
								onClose={closeTab}
								onFocus={focusTab}
								tabs={openTabs}
							/>
						</>
					) : null}
					<div className="recents-head">
						<span>Recents</span>
					</div>
					<TaskHistory
						currentTaskId={activeTask?.id}
						items={history}
						onSelect={openTask}
						query={historyQuery}
						running={taskRunning}
					/>
				</div>
				<div className="nav-foot">
					<span className="nav-avatar">{(welcome.deviceName || "?").slice(0, 1).toUpperCase()}</span>
					<span className="nav-foot-id">
						<span className="nav-foot-name">{welcome.deviceName}</span>
						<span className="nav-foot-sub">
							<span className={`conn-dot ${connection === "online" ? "online" : "offline"}`} />
							{baseUrl.replace(/^https?:\/\//, "")}
						</span>
					</span>
					<button className="link" onClick={onDisconnect} type="button">
						Disconnect
					</button>
				</div>
			</aside>
			{sidebarOpen ? <div className="scrim nav-scrim" onClick={() => setSidebarOpen(false)} /> : null}

			<main className="chat">
				<header className="chat-head">
					<button
						aria-label="Tasks"
						className="icon-btn nav-toggle"
						onClick={() => setSidebarOpen((open) => !open)}
						type="button">
						☰
					</button>
					<div className="chat-head-title">
						<div className="chat-title">
							{nothingShared ? "No shared conversation" : activeTask?.task || "No active task"}
						</div>
						<div className="chat-sub">
							{project ? <span className="chat-project">{project}</span> : null}
							<span className={`status-pill ${taskRunning ? "working" : ask ? "needs" : "idle"}`}>
								{taskRunning ? <span className="pulse-dot" /> : null}
								{status}
							</span>
							{connection === "reconnecting" ? (
								<span className="conn-badge reconnecting">
									<span className="spinner tiny inline" /> Reconnecting…
								</span>
							) : null}
						</div>
					</div>
					<div className="chat-head-actions">
						{diffTotals.adds + diffTotals.removes > 0 ? (
							<span
								className="diff-chip"
								data-testid="diff-chip"
								title={`${diffTotals.adds} added, ${diffTotals.removes} removed`}>
								{diffTotals.adds > 0 ? (
									<span className="plus">+{formatCompactCount(diffTotals.adds)}</span>
								) : null}
								{diffTotals.removes > 0 ? (
									<span className="minus">−{formatCompactCount(diffTotals.removes)}</span>
								) : null}
							</span>
						) : null}
						<button
							className="icon-btn agents-btn"
							onClick={() => setAgentsOpen(true)}
							title="Agent map"
							type="button">
							⚡{runningAgents > 0 ? <span className="badge">{runningAgents}</span> : null}
						</button>
						<button
							aria-label="Details"
							className="icon-btn rail-toggle"
							onClick={() => setEnvOpen((open) => !open)}
							type="button">
							ⓘ
						</button>
					</div>
				</header>

				{error ? (
					<div className="banner error">
						<span>{error}</span>
						<button className="link" onClick={() => setError(null)} type="button">
							Dismiss
						</button>
					</div>
				) : null}
				{incomplete ? (
					<div className="banner warn">
						Transcript incomplete: showing {incomplete.have} of {incomplete.want} messages.
					</div>
				) : null}

				{draftTab === null ? (
					nothingShared ? (
						<div className="draft-tab" role="status">
							<span className="draft-tab-title">No conversation is shared</span>
							<span className="draft-tab-hint">
								Turn on the Remote switch in the conversation you want to control here, or send a prompt to start
								a new one.
							</span>
						</div>
					) : !focusedShared ? (
						<div className="draft-tab" role="status">
							<span className="draft-tab-title">No conversation is open here</span>
							<span className="draft-tab-hint">
								Pick a shared conversation from the list on the left, or send a prompt to start a new one.
							</span>
						</div>
					) : (
						<>
							<Transcript
								actions={actions}
								hasOlder={windowState.startIndex > 0}
								loadingOlder={windowState.loadingOlder}
								messages={messages}
								onLoadOlder={loadOlderTranscript}
								pendingAskTs={pendingAsk?.ts}
								running={taskRunning}
								windowStart={windowState.startIndex}
							/>

							<QueuedPrompts busy={busy} items={state?.queuedPrompts ?? []} onCancel={cancelQueued} />
						</>
					)
				) : (
					<div className="draft-tab">
						<span className="draft-tab-title">New task</span>
						<span className="draft-tab-hint">
							Send a prompt below to start it in a new tab. The current tab keeps running.
						</span>
					</div>
				)}

				<Composer
					autoApprove={approvalChips.length > 0}
					busy={busy}
					foregroundCommandRunning={foregroundCommandRunning}
					hasActiveTask={Boolean(activeTask) && draftTab === null && focusedShared}
					mode={state?.mode}
					model={modelLabel(state)}
					onProceedWhileRunning={proceedWhileRunning}
					onRespond={(responseType, text, attachments) => void respond(responseType, text, attachments)}
					onStop={stopTask}
					onSubmitText={handleSubmitText}
					onToggleMode={toggleMode}
					onUploadFile={uploadAttachment}
					plan={plan}
					project={project}
					reconnecting={connection === "reconnecting"}
					running={taskRunning}
				/>
			</main>

			<aside className={`rail${envOpen ? " open" : ""}`}>
				<EnvironmentPanel
					baseUrl={baseUrl}
					messages={messages}
					onClose={() => setEnvOpen(false)}
					onOpenAgents={() => {
						setEnvOpen(false)
						setAgentsOpen(true)
					}}
					pushBase={subscribeBase}
					pushKey={pushKey}
					runs={runs}
					state={state}
					token={token}
					welcome={welcome}
				/>
			</aside>
			{envOpen ? <div className="scrim rail-scrim" onClick={() => setEnvOpen(false)} /> : null}

			{agentsOpen ? <AgentMap client={client} onClose={() => setAgentsOpen(false)} runs={runs} /> : null}
		</div>
	)
}
