import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { type ApiReqTotals, type ClineMessage, formatCost, formatElapsed, formatTokens, narrationMap } from "../lib/conversation"
import { type ActionGroupSummary, groupTranscript } from "../lib/grouping"
import { MessageRow } from "./rows"
import type { RowActions } from "./rows/actions"

interface TranscriptProps {
	messages: ClineMessage[]
	/** `ts` of the ask the extension is blocked on, if any. */
	pendingAskTs?: number
	/** True while the agent is working on the turn. */
	running: boolean
	actions: RowActions
	/** True when older rows exist on the host that the window has not paged in yet. */
	hasOlder?: boolean
	/** True while a page of older rows is in flight. */
	loadingOlder?: boolean
	/** Page the previous rows in (called when the transcript is scrolled to the top). */
	onLoadOlder?: () => void
	/** Index of the first row held in the full transcript; decreases as older rows load. */
	windowStart?: number
}

function ApiDivider({ totals }: { totals: ApiReqTotals }) {
	const parts: string[] = []
	if (totals.calls > 0) {
		parts.push(`${totals.calls} model call${totals.calls === 1 ? "" : "s"}`)
	}
	const tokens = totals.tokensIn + totals.tokensOut
	if (tokens > 0) {
		parts.push(`${formatTokens(tokens)} tokens`)
	}
	if (totals.cost > 0) {
		parts.push(formatCost(totals.cost))
	}
	const label = parts.length > 0 ? parts.join(" · ") : "Waiting for model…"
	return (
		<div className="divider-row api-divider">
			<span className="divider-line" />
			<span className="divider-text">{label}</span>
			<span className="divider-line" />
		</div>
	)
}

interface ActionGroupProps {
	rows: ClineMessage[]
	summary: ActionGroupSummary
	open: boolean
	onToggle: () => void
	actions: RowActions
	/** Row `ts` → what the assistant said or thought before it (see `narrationMap`). */
	narrations: Map<number, string>
}

/** Collapsed run of commands/tool calls: "Ran 5 commands ›", expandable in place. */
function ActionGroup({ rows, summary, open, onToggle, actions, narrations }: ActionGroupProps) {
	const diff = summary.adds + summary.removes > 0
	return (
		<div className={`action-group${open ? " open" : ""}${summary.running ? " running" : ""}`}>
			<button aria-expanded={open} className="group-head" onClick={onToggle} type="button">
				<span className="group-label">
					{summary.running && summary.liveCommand ? `Running ${summary.liveCommand}` : summary.label}
				</span>
				{summary.calls > 0 ? (
					<span className="group-meta mono">
						{summary.calls} call{summary.calls === 1 ? "" : "s"}
						{summary.tokens > 0 ? ` · ${formatTokens(summary.tokens)} tok` : ""}
					</span>
				) : null}
				{diff ? (
					<span className="group-diff mono">
						{summary.adds > 0 ? <span className="plus">+{summary.adds}</span> : null}
						{summary.removes > 0 ? <span className="minus">−{summary.removes}</span> : null}
					</span>
				) : null}
				<span className="group-chevron">{open ? "⌄" : "›"}</span>
			</button>
			{open ? (
				<div className="group-body">
					{rows.map((row) => (
						<MessageRow actions={actions} key={row.ts} message={row} narration={narrations.get(row.ts)} />
					))}
				</div>
			) : null}
		</div>
	)
}

/** Bottom status line while the agent works: "••• Running a command 11s". */
function RunningRow({ messages }: { messages: ClineMessage[] }) {
	const tail = messages[messages.length - 1]
	const kind = tail?.type === "say" ? tail.say : undefined
	let label = "Working"
	if (kind === "command") {
		label = "Running a command"
	} else if (kind === "tool") {
		label = "Using a tool"
	} else if (kind === "reasoning") {
		label = "Thinking"
	} else if (kind === "text") {
		label = "Writing"
	} else if (kind === "api_req_started") {
		label = "Waiting for the model"
	}
	// The elapsed clock ticks once a second and counts from when the current step
	// began. `ts` is a message IDENTITY (a host-seeded counter), never a wall
	// clock: counting from it showed "43840s" for a command that had just
	// started. A row that is still streaming carries the host's wall clock
	// (`createdAt`), so a reload mid-command keeps the real elapsed time; any
	// other row starts its clock when it appears here. Both reset when the step
	// changes.
	const startedRef = useRef<{ ts: number | undefined; at: number }>({ ts: undefined, at: Date.now() })
	if (tail?.ts !== startedRef.current.ts) {
		const liveStart = tail?.partial === true ? tail.createdAt : undefined
		startedRef.current = { ts: tail?.ts, at: liveStart ?? Date.now() }
	}
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [])
	const seconds = tail ? Math.max(0, Math.round((now - startedRef.current.at) / 1000)) : 0
	return (
		<div className="running-row" role="status">
			<span aria-hidden="true" className="running-dots">
				<i />
				<i />
				<i />
			</span>
			<span className="running-label">{label}…</span>
			{seconds >= 1 ? <span className="running-time">{formatElapsed(seconds * 1000)}</span> : null}
		</div>
	)
}

const NEAR_BOTTOM_PX = 96
// Scrolling within this many pixels of the top pages the previous rows in. There is
// no button: reaching the top edge is the gesture, the same one the VS Code webview
// uses (Virtuoso's startReached).
const LOAD_OLDER_PX = 120

export function Transcript({
	messages,
	pendingAskTs,
	running,
	actions,
	hasOlder = false,
	loadingOlder = false,
	onLoadOlder,
	windowStart = 0,
}: TranscriptProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const [atBottom, setAtBottom] = useState(true)
	const [unseen, setUnseen] = useState(0)
	const [expanded, setExpanded] = useState<Record<string, boolean>>({})
	const countRef = useRef(0)
	// Scroll metrics captured before a page of older rows lands, so the rows the
	// reader was looking at stay put when content is inserted above them.
	const anchorRef = useRef<{ top: number; height: number } | null>(null)
	const prevWindowStartRef = useRef(windowStart)
	// `ts` of the row a prepend put at the head, so the new-conversation reset below
	// does not fire for it.
	const prependedHeadRef = useRef<number | null>(null)

	const items = useMemo(() => groupTranscript(messages, pendingAskTs), [messages, pendingAskTs])
	// What the assistant said or thought before each command: the row's label
	// when the model sent no `description`.
	const narrations = useMemo(() => narrationMap(messages), [messages])
	const tail = messages[messages.length - 1]
	const tailKey = tail ? `${tail.ts}:${tail.text?.length ?? 0}:${tail.partial ? 1 : 0}` : ""

	const scrollToBottom = useCallback((smooth: boolean) => {
		const element = scrollRef.current
		if (!element) {
			return
		}
		// Only ever scroll vertically. iOS lets a touch pan drag an
		// overflow-x: hidden scroller sideways and keeps the offset, which
		// shifts every row off-screen; pin the horizontal offset back to 0.
		element.scrollLeft = 0
		element.scrollTo({ top: element.scrollHeight, behavior: smooth ? "smooth" : "auto" })
	}, [])

	const handleScroll = useCallback(() => {
		const element = scrollRef.current
		if (!element) {
			return
		}
		if (element.scrollLeft !== 0) {
			element.scrollLeft = 0
		}
		const near = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_BOTTOM_PX
		setAtBottom(near)
		if (near) {
			setUnseen(0)
		}
		if (hasOlder && !loadingOlder && element.scrollTop <= LOAD_OLDER_PX) {
			anchorRef.current = { top: element.scrollTop, height: element.scrollHeight }
			onLoadOlder?.()
		}
	}, [hasOlder, loadingOlder, onLoadOlder])

	// Follow the tail while the reader is at the bottom; otherwise count what arrived.
	// A page of older rows is not "what arrived": it lands above the viewport and the
	// scroll offset is grown by exactly the height that was added above, so the row the
	// reader was looking at does not move.
	useEffect(() => {
		const prevStart = prevWindowStartRef.current
		prevWindowStartRef.current = windowStart
		if (windowStart < prevStart) {
			const anchor = anchorRef.current
			anchorRef.current = null
			const element = scrollRef.current
			if (anchor && element) {
				const added = element.scrollHeight - anchor.height
				element.scrollTop = anchor.top + Math.max(0, added)
			}
			prependedHeadRef.current = messages[0]?.ts ?? null
			countRef.current = messages.length
			return
		}
		const delta = Math.max(0, messages.length - countRef.current)
		countRef.current = messages.length
		if (atBottom) {
			scrollToBottom(false)
		} else if (delta > 0) {
			setUnseen((value) => value + delta)
		}
	}, [atBottom, messages.length, scrollToBottom, tailKey, windowStart, messages])

	// A new conversation replaces the list: snap back to the bottom.
	const firstTs = messages[0]?.ts ?? 0
	useEffect(() => {
		if (prependedHeadRef.current === firstTs) {
			// The head changed because older rows were paged in, not because the
			// conversation changed: keep the reader's place.
			prependedHeadRef.current = null
			return
		}
		countRef.current = 0
		setExpanded({})
		setAtBottom(true)
		setUnseen(0)
		scrollToBottom(false)
	}, [firstTs, scrollToBottom])

	const jumpToLatest = () => {
		setAtBottom(true)
		setUnseen(0)
		scrollToBottom(true)
	}

	const showsRunningRow = running && !(tail?.type === "say" && (tail.say === "text" || tail.say === "reasoning"))

	return (
		<div className="transcript-wrap">
			<div className="transcript" onScroll={handleScroll} ref={scrollRef}>
				<div className="transcript-inner">
					{loadingOlder ? <p className="muted small empty-hint">Loading earlier messages…</p> : null}
					{items.length === 0 ? (
						<p className="muted small empty-hint">No messages yet. Send a prompt to start a task.</p>
					) : null}
					{items.map((item) =>
						item.kind === "api" ? (
							<ApiDivider key={item.key} totals={item.totals} />
						) : item.kind === "group" ? (
							<ActionGroup
								actions={actions}
								key={item.key}
								narrations={narrations}
								onToggle={() => setExpanded((current) => ({ ...current, [item.key]: !current[item.key] }))}
								open={expanded[item.key] === true}
								rows={item.rows}
								summary={item.summary}
							/>
						) : (
							<MessageRow
								actions={actions}
								key={item.key}
								message={item.message}
								narration={narrations.get(item.message.ts)}
								pending={item.message.ts === pendingAskTs}
							/>
						),
					)}
					{showsRunningRow ? <RunningRow messages={messages} /> : null}
				</div>
			</div>
			{!atBottom ? (
				<button className="jump-latest" onClick={jumpToLatest} type="button">
					{unseen > 0 ? `Jump to latest (${unseen} new)` : "Jump to latest"}
				</button>
			) : null}
		</div>
	)
}
