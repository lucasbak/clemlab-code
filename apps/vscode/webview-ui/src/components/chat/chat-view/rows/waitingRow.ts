import type { ClineMessage } from "@shared/ExtensionMessage"

/**
 * Sentinel ts for the synthetic waiting row rendered while the agent works and
 * nothing visible is streaming yet. Not a real message; ignored when deriving
 * scroll triggers from the tail of the rendered list.
 */
export const WAITING_ROW_TS = Number.MIN_SAFE_INTEGER

/** Placeholder message the waiting row is keyed on (see `AgentStatusLine`). */
export const WAITING_ROW: ClineMessage = {
	ts: WAITING_ROW_TS,
	type: "say",
	say: "reasoning",
	partial: true,
	text: "",
}
