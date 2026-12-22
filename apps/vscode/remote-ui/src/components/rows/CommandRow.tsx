import { useState } from "react"
import type { RowActions } from "./actions"

interface CommandRowProps {
	command: string
	output: string
	partial?: boolean
	pending?: boolean
	actions: RowActions
}

/**
 * A shell command as one step row: "Bash  git status  6 lines ›". Output stays
 * collapsed behind the row head (as in the redesign) so a long transcript stays
 * scannable; tapping the row opens the full output.
 */
export function CommandRow({ command, output, partial, pending, actions }: CommandRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = output ? output.replace(/\n$/, "").split("\n") : []
	const hasOutput = lines.length > 0

	return (
		<div className={`row command-row${pending ? " pending" : ""}`}>
			<button
				aria-expanded={hasOutput ? expanded : undefined}
				className="row-head"
				disabled={!hasOutput}
				onClick={() => setExpanded((value) => !value)}
				title={command || "(empty command)"}
				type="button">
				<span className="row-verb">Bash</span>
				<span className="row-detail mono">{command || "(empty command)"}</span>
				{partial ? <span className="spinner tiny" /> : null}
				{hasOutput ? (
					<span className="row-stats">
						{lines.length} line{lines.length === 1 ? "" : "s"}
					</span>
				) : null}
				{hasOutput ? <span className="row-chevron">{expanded ? "⌄" : "›"}</span> : null}
			</button>
			{expanded && hasOutput ? (
				<div className="command-output">
					<pre className="code">{lines.join("\n")}</pre>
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
