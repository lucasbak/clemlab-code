/**
 * Turns state snapshots into "task finished" / "needs your input" notifications.
 *
 * The host already pushes the full ExtensionState to subscribers every 150 ms
 * while a turn runs, so the notifier needs no polling of its own: it observes the
 * same snapshots and fires only on transitions at the tail of the transcript.
 * `classifyTransition` is pure so the rules are unit-testable without VS Code.
 */

/** The subset of ClineMessage the classifier reads. */
export interface NotifierMessage {
	ts: number
	type: "ask" | "say"
	ask?: string
	say?: string
	text?: string
	partial?: boolean
}

export interface NotifierSnapshot {
	/** Current task id; a change means a new conversation and resets the baseline. */
	taskId?: string
	/** Task title (the first user prompt), used in the notification title. */
	taskTitle?: string
	/** Host turn phase (`TurnPhase`); absent on legacy hosts. */
	phase?: string
	/** Last non-partial message of the transcript. */
	tail?: NotifierMessage
}

export type NotifyKind = "completed" | "needs_input"

export interface NotifyEvent {
	kind: NotifyKind
	/** Stable identity for dedupe: kind + message ts. */
	key: string
	ts: number
	title: string
	body: string
	taskTitle?: string
	taskId?: string
}

const COMPLETION_KINDS = new Set(["completion_result", "plan_completion_result"])

const TOOL_VERBS: Record<string, string> = {
	editedExistingFile: "Edit",
	newFileCreated: "Create",
	fileDeleted: "Delete",
	readFile: "Read",
	listFilesTopLevel: "List",
	listFilesRecursive: "List",
	listCodeDefinitionNames: "Outline",
	searchFiles: "Search",
}

/** First `max` characters of `text` with whitespace collapsed, for a notification body. */
export function excerpt(text: string | undefined, max = 160): string {
	const collapsed = (text ?? "").replace(/\s+/g, " ").trim()
	if (collapsed.length <= max) {
		return collapsed
	}
	return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function parseObject(text: string | undefined): Record<string, unknown> | undefined {
	if (!text) {
		return undefined
	}
	try {
		const parsed = JSON.parse(text) as unknown
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
	} catch {
		return undefined
	}
}

function basename(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key]
	return typeof value === "string" && value.trim() ? value : undefined
}

/** Title/body for a pending ask the agent is blocked on. */
export function describeAsk(message: NotifierMessage): { title: string; body: string } {
	const ask = message.ask ?? ""
	const text = message.text
	const payload = parseObject(text)
	switch (ask) {
		case "tool": {
			const tool = stringField(payload, "tool")
			const path = stringField(payload, "path")
			const verb = tool ? (TOOL_VERBS[tool] ?? tool) : undefined
			const body = [verb, path ? basename(path) : undefined].filter(Boolean).join(" ")
			return { title: "Approval needed", body: body || excerpt(text) || "A tool call is waiting for approval." }
		}
		case "command": {
			const command = (text ?? "").split("\nOutput:")[0]?.replace(/^`|`$/g, "").trim()
			return { title: "Approval needed", body: excerpt(command) || "A command is waiting for approval." }
		}
		case "use_mcp_server": {
			const server = stringField(payload, "serverName")
			const tool = stringField(payload, "toolName")
			return { title: "Approval needed", body: `MCP ${server ?? "server"} / ${tool ?? "tool"}` }
		}
		case "browser_action_launch":
			return { title: "Approval needed", body: excerpt(stringField(payload, "action") ?? text) || "Use the browser." }
		case "followup": {
			const question = stringField(payload, "question") ?? text
			return { title: "Question for you", body: excerpt(question) || "The agent asked a question." }
		}
		case "plan_mode_respond": {
			const response = stringField(payload, "response") ?? text
			return { title: "Plan ready", body: excerpt(response) || "The plan is ready for review." }
		}
		case "act_mode_respond": {
			const response = stringField(payload, "response") ?? text
			return { title: "Question for you", body: excerpt(response) || "The agent is waiting for your reply." }
		}
		case "resume_task":
			return { title: "Task paused", body: "Resume the task?" }
		case "resume_completed_task":
			return { title: "Task paused", body: "Resume the completed task?" }
		case "api_req_failed":
			return { title: "Request failed", body: "The model request failed. Retry or cancel." }
		default:
			return { title: "Needs your input", body: excerpt(text) || ask.replace(/_/g, " ") || "The agent needs you." }
	}
}

function tailChanged(previous: NotifierSnapshot, next: NotifierSnapshot): boolean {
	const before = previous.tail
	const after = next.tail
	if (!after) {
		return false
	}
	if (!before) {
		return true
	}
	return before.ts !== after.ts || before.type !== after.type || before.ask !== after.ask || before.say !== after.say
}

/**
 * The notification a transition from `prev` to `next` deserves, or null.
 *
 * Only a non-partial message at the tail of the transcript can trigger one:
 * a completion row ("task finished") or an ask the agent is blocked on
 * ("needs input"). While the host reports `phase: "streaming"` a trailing ask
 * row is stale (the agent is about to rewrite or auto-approve it), so it is
 * ignored — the same rule the remote UI's findPendingAsk applies.
 */
export function classifyTransition(prev: NotifierSnapshot, next: NotifierSnapshot): NotifyEvent | null {
	if (!tailChanged(prev, next)) {
		return null
	}
	const tail = next.tail
	if (!tail) {
		return null
	}
	const kind = tail.type === "ask" ? tail.ask : tail.say
	if (!kind) {
		return null
	}
	if (COMPLETION_KINDS.has(kind)) {
		return {
			kind: "completed",
			key: `completed:${tail.ts}`,
			ts: tail.ts,
			title: next.taskTitle ? `Finished: ${clip(next.taskTitle, 48)}` : "Task finished",
			body: excerpt(tail.text) || "The task finished.",
			taskTitle: next.taskTitle,
			taskId: next.taskId,
		}
	}
	if (tail.type !== "ask") {
		return null
	}
	if (next.phase === "streaming" || next.phase === "idle" || next.phase === "completed") {
		return null
	}
	const { title, body } = describeAsk(tail)
	return {
		kind: "needs_input",
		key: `needs:${tail.ts}`,
		ts: tail.ts,
		title,
		body,
		taskTitle: next.taskTitle,
		taskId: next.taskId,
	}
}

/** The state fields the notifier reads (a subset of ExtensionState). */
export interface NotifierStateLike {
	currentTaskItem?: { id?: string; task?: string }
	clineMessages?: NotifierMessage[]
	turnState?: { phase?: string }
}

/**
 * Builds the notifier snapshot from a state push. `transcript` overrides
 * `state.clineMessages`, which the host omits from large snapshots (see
 * state-envelope.ts) — pass the live transcript from the task in that case.
 */
export function snapshotFromState(state: NotifierStateLike, transcript?: NotifierMessage[]): NotifierSnapshot {
	const messages = transcript && transcript.length > 0 ? transcript : (state.clineMessages ?? [])
	let tail: NotifierMessage | undefined
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]
		if (!message.partial) {
			tail = message
			break
		}
	}
	let titleFromMessages: string | undefined
	for (const message of messages) {
		if (message.type === "say" && message.say === "task" && message.text) {
			titleFromMessages = message.text
			break
		}
	}
	return {
		taskId: state.currentTaskItem?.id,
		taskTitle: state.currentTaskItem?.task ?? titleFromMessages,
		phase: state.turnState?.phase,
		tail,
	}
}

const DEFAULT_DEBOUNCE_MS = 1_500

export interface RemoteNotifierOptions {
	/** Delivers the notification (push fan-out). */
	send: (event: NotifyEvent) => Promise<void> | void
	/** True while a paired device is on screen; suppresses the notification. */
	isSuppressed?: () => boolean
	/** How long a transition must hold before it is sent (default 1500 ms). */
	debounceMs?: number
}

interface PendingNotification {
	event: NotifyEvent
	previous: NotifierSnapshot
	timer: ReturnType<typeof setTimeout>
}

/**
 * Debounces transitions and suppresses notifications the user does not need:
 * - the first snapshot of a conversation is only a baseline (no notification
 *   for an ask that was already pending before the host started),
 * - each conversation is tracked on its own key, so a background tab that
 *   finishes while another tab is focused still notifies,
 * - an ask answered inside the debounce window (auto-approved tool, quick
 *   reply) never fires,
 * - nothing is sent while a paired device reports it is on screen.
 */
export class RemoteNotifier {
	private snapshots = new Map<string, NotifierSnapshot>()
	private lastNotifiedKeys = new Map<string, string>()
	private pending = new Map<string, PendingNotification>()

	constructor(private readonly options: RemoteNotifierOptions) {}

	observe(next: NotifierSnapshot): void {
		const key = next.taskId ?? ""
		const previous = this.snapshots.get(key)
		this.snapshots.set(key, next)
		if (!previous) {
			return
		}
		const event = classifyTransition(previous, next)
		if (!event) {
			return
		}
		const queued = this.pending.get(key)
		if (event.key === this.lastNotifiedKeys.get(key) || event.key === queued?.event.key) {
			return
		}
		this.cancelPending(key)
		const entry: PendingNotification = {
			event,
			previous,
			timer: setTimeout(() => this.fire(key, entry), this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS),
		}
		entry.timer.unref?.()
		this.pending.set(key, entry)
	}

	private fire(key: string, entry: PendingNotification): void {
		if (this.pending.get(key) !== entry) {
			return
		}
		this.pending.delete(key)
		const current = this.snapshots.get(key)
		if (!current) {
			return
		}
		// Re-classify against the latest snapshot: the ask may have been answered
		// (auto-approved tool, quick reply) inside the debounce window.
		const confirmed = classifyTransition(entry.previous, current)
		if (!confirmed || confirmed.key !== entry.event.key) {
			return
		}
		this.lastNotifiedKeys.set(key, confirmed.key)
		if (this.options.isSuppressed?.()) {
			return
		}
		void Promise.resolve(this.options.send(confirmed)).catch(() => undefined)
	}

	/** Drops one conversation that is no longer open (its tab closed). */
	forget(taskId: string): void {
		this.cancelPending(taskId)
		this.snapshots.delete(taskId)
		this.lastNotifiedKeys.delete(taskId)
	}

	/** Keeps only the conversations still open, forgetting the ones that closed. */
	prune(openTaskIds: readonly string[]): void {
		const open = new Set(openTaskIds)
		for (const key of [...this.snapshots.keys()]) {
			if (!open.has(key)) {
				this.forget(key)
			}
		}
	}

	dispose(): void {
		for (const key of [...this.pending.keys()]) {
			this.cancelPending(key)
		}
		this.snapshots.clear()
		this.lastNotifiedKeys.clear()
	}

	private cancelPending(key: string): void {
		const pending = this.pending.get(key)
		if (pending) {
			clearTimeout(pending.timer)
			this.pending.delete(key)
		}
	}
}
