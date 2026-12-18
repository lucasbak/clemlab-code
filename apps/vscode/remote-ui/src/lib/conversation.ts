/** Pure helpers that turn the extension's state into what the remote UI renders. */

export interface ClineMessage {
	ts: number
	type: "ask" | "say"
	ask?: string
	say?: string
	text?: string
	reasoning?: string
	partial?: boolean
	images?: string[]
	files?: string[]
}

export interface HistoryItem {
	id: string
	task: string
	ts: number
	totalCost?: number
	isFavorited?: boolean
}

export interface ExtensionState {
	mode?: "plan" | "act"
	clineMessages?: ClineMessage[]
	currentTaskItem?: HistoryItem
	taskHistory?: HistoryItem[]
	queuedPrompts?: unknown[]
	backgroundCommandRunning?: boolean
}

/**
 * Merges the last full state snapshot with streaming partial messages.
 * A non-partial message always wins over a partial with the same `ts`.
 */
export function mergeMessages(base: ClineMessage[], partials: Record<number, ClineMessage>): ClineMessage[] {
	const byTs = new Map<number, ClineMessage>()
	for (const message of base) {
		byTs.set(message.ts, message)
	}
	for (const partial of Object.values(partials)) {
		const existing = byTs.get(partial.ts)
		if (!existing || existing.partial) {
			byTs.set(partial.ts, partial)
		}
	}
	return [...byTs.values()].sort((a, b) => a.ts - b.ts)
}

/** The ask the extension is currently blocked on, if any. */
export function findPendingAsk(messages: ClineMessage[]): ClineMessage | undefined {
	const last = messages[messages.length - 1]
	if (last && last.type === "ask" && !last.partial && last.ask) {
		return last
	}
	return undefined
}

export type AskActionKind = "text" | "yesno" | "resume"

export interface AskActionPlan {
	kind: AskActionKind
	yesLabel?: string
	noLabel?: string
}

const TEXT_ASKS = new Set(["followup", "plan_mode_respond", "act_mode_respond", "completion_result", "command_output"])
const RESUME_ASKS = new Set(["resume_task", "resume_completed_task"])

const BUTTON_LABELS: Record<string, { yesLabel: string; noLabel: string }> = {
	command: { yesLabel: "Run command", noLabel: "Reject" },
	tool: { yesLabel: "Approve", noLabel: "Reject" },
	api_req_failed: { yesLabel: "Retry", noLabel: "Cancel" },
	browser_action_launch: { yesLabel: "Allow", noLabel: "Deny" },
	use_mcp_server: { yesLabel: "Approve", noLabel: "Reject" },
	mistake_limit_reached: { yesLabel: "Proceed", noLabel: "Cancel" },
	condense: { yesLabel: "Yes", noLabel: "No" },
	summarize_task: { yesLabel: "Yes", noLabel: "No" },
	new_task: { yesLabel: "Start new task", noLabel: "No" },
}

/** Decides which controls the composer shows for the pending ask. */
export function planForAsk(ask: string | undefined): AskActionPlan {
	if (ask && RESUME_ASKS.has(ask)) {
		return { kind: "resume", yesLabel: "Resume" }
	}
	if (!ask || TEXT_ASKS.has(ask)) {
		return { kind: "text" }
	}
	return { kind: "yesno", ...(BUTTON_LABELS[ask] ?? { yesLabel: "Yes", noLabel: "No" }) }
}
