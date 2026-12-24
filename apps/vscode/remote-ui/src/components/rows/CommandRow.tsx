import { useState } from "react"
import { describeCommand } from "../../lib/conversation"
import type { RowActions } from "./actions"

interface CommandRowProps {
	command: string
	output: string
	/** The model's own sentence for what the command does and why. */
	description?: string
	/**
	 * What the assistant said or thought just before running it, when the model
	 * sent no `description`: "Let me check which bundle shipped" beats
	 * `head /tmp/vsix.log`.
	 */
	narration?: string
	partial?: boolean
	pending?: boolean
	actions: RowActions
}

/**
 * A shell command as one step row: "Bash  Run the webview unit tests  6 lines ›".
 * The head shows the model's one-sentence summary of the command; when the model
 * sent none it shows what the assistant said or thought just before the call,
 * and only as a last resort a label derived from the command line (never a bare
 * program name when an operand exists). Output (and the raw command, when a
 * summary replaced it) stays collapsed behind the row head so a long transcript
 * stays scannable; tapping the row opens it.
 */
export function CommandRow({ command, output, description, narration, partial, pending, actions }: CommandRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = output ? output.replace(/\n$/, "").split("\n") : []
	const hasOutput = lines.length > 0
	const label = description?.trim() || narration?.trim() || describeCommand(command) || command
	const showCommand = command.trim().length > 0 && label !== command
	const hasDetails = hasOutput || showCommand

	return (
		<div className={`row command-row${pending ? " pending" : ""}`}>
			<button
				aria-expanded={hasDetails ? expanded : undefined}
				className="row-head"
				disabled={!hasDetails}
				onClick={() => setExpanded((value) => !value)}
				title={command || "(empty command)"}
				type="button">
				<span className="row-verb">Bash</span>
				<span className="row-detail">{label || "(empty command)"}</span>
				{partial ? <span className="spinner tiny" /> : null}
				{hasOutput ? (
					<span className="row-stats">
						{lines.length} line{lines.length === 1 ? "" : "s"}
					</span>
				) : null}
				{hasDetails ? <span className="row-chevron">{expanded ? "⌄" : "›"}</span> : null}
			</button>
			{expanded && hasDetails ? (
				<div className="command-output">
					{showCommand ? <pre className="code">{command}</pre> : null}
					{hasOutput ? <pre className="code">{lines.join("\n")}</pre> : null}
				</div>
			) : null}
			{pending ? (
				<div className="row-actions">
					<button
						className="primary"
						disabled={actions.busy}
						onClick={() => actions.onRespond("yesButtonClicked")}
						type="button">
						Run command
					</button>
					<button
						className="danger"
						disabled={actions.busy}
						onClick={() => actions.onRespond("noButtonClicked")}
						type="button">
						Reject
					</button>
				</div>
			) : null}
		</div>
	)
}
