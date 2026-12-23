import { useState } from "react"
import type { RowActions } from "./actions"
import { parseJson } from "./conversation"

interface ErrorRowProps {
	text: string | undefined
	/** `ask:"api_req_failed"` is answerable with Retry / Cancel. */
	pending?: boolean
	actions?: RowActions
}

interface ApiReqFailedInfo {
	message?: string
	error?: string
	retryAfter?: number
}

/** Extracts a readable message from `ask:"api_req_failed"` (reshaped error JSON) or plain text. */
function errorMessage(text: string | undefined): { message: string; details?: string } {
	if (!text) {
		return { message: "Request failed" }
	}
	const parsed = parseJson<ApiReqFailedInfo & Record<string, unknown>>(text)
	if (!parsed) {
		return { message: text }
	}
	const message =
		(typeof parsed.message === "string" && parsed.message) ||
		(typeof parsed.error === "string" && parsed.error) ||
		(typeof parsed.streamingFailedMessage === "string" && parsed.streamingFailedMessage) ||
		"Request failed"
	const rest: Record<string, unknown> = { ...parsed }
	delete rest.message
	delete rest.error
	delete rest.retryAfter
	delete rest.streamingFailedMessage
	const details = Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : undefined
	return { message, details }
}

/** A failed request: one line, the payload behind a chevron, Retry / Cancel while pending. */
export function ErrorRow({ text, pending, actions }: ErrorRowProps) {
	const [open, setOpen] = useState(false)
	const { message, details } = errorMessage(text)
	return (
		<div className={`row error-row${pending ? " pending" : ""}`}>
			<button
				aria-expanded={details ? open : undefined}
				className="row-head"
				disabled={!details}
				onClick={() => setOpen((value) => !value)}
				type="button">
				<span className="row-verb">Error</span>
				<span className="row-detail">{message}</span>
				{details ? <span className="row-chevron">{open ? "⌄" : "›"}</span> : null}
			</button>
			{open && details ? <pre className="code">{details}</pre> : null}
			{pending && actions?.onRespond ? (
				<div className="row-actions">
					<button
						className="primary"
						disabled={actions.busy}
						onClick={() => (actions.onRetry ? actions.onRetry() : actions.onRespond?.("yesButtonClicked"))}
						type="button">
						Retry
					</button>
					<button
						className="danger"
						disabled={actions.busy}
						onClick={() => actions.onRespond?.("noButtonClicked")}
						type="button">
						Cancel
					</button>
				</div>
			) : null}
		</div>
	)
}
