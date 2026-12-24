import type { ClineMessage } from "@shared/ExtensionMessage"

/**
 * Callbacks a transcript row may use for its inline affordances. Everything is
 * optional: a row rendered without actions (history, tests, stories) simply
 * shows no buttons.
 */
export interface RowActions {
	/** True while an answer is in flight — disables the row's buttons. */
	busy?: boolean
	/** Answer the pending ask (Approve / Reject, Retry / Cancel, …). */
	onRespond?: (responseType: "yesButtonClicked" | "noButtonClicked", text?: string) => void
	/** Send a free-text answer to a pending question (option buttons). */
	onReply?: (text: string) => void
	/** Retry the last failed request (error rows). */
	onRetry?: () => void
	/**
	 * Let the turn continue while the foreground command keeps running in the
	 * terminal (the running command row's "Run in background"). Set only while
	 * such a command is actually awaited — same RPC as the footer's
	 * "Proceed While Running" button.
	 */
	onProceedWhileRunning?: () => void
	/** Quote a text selection into the composer. */
	onSetQuote?: (text: string) => void
}

/** Props shared by every row renderer. */
export interface RowProps {
	message: ClineMessage
	/** True when this message is the ask the extension is blocked on. */
	pending?: boolean
	actions?: RowActions
	/** True for the last row in the transcript (shows the turn-end affordances). */
	isLast?: boolean
	/** Send a prompt into the conversation (edit-and-regenerate / new task). */
	sendMessage?: (text: string, images: string[], files: string[]) => void
}
