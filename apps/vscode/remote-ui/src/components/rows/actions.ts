/** Callbacks every transcript row may use for inline actions. */
export interface RowActions {
	busy: boolean
	/** Answer the pending ask (inline Approve / Reject buttons). */
	onRespond: (responseType: "yesButtonClicked" | "noButtonClicked", text?: string) => void
	/** Send a free-text answer to the pending ask (question option buttons). */
	onReply?: (text: string) => void
	/** Open the Agent map sheet (subagent rows). */
	onOpenAgents?: () => void
}
