import { useState } from "react"
import type { RowActions } from "./actions"

interface CommandRowProps {
	command: string
	output: string
	partial?: boolean
	pending?: boolean
	actions: RowActions
}

// Keep command output to a few lines so the transcript stays scannable on a phone.
const COLLAPSED_LINES = 4

export function CommandRow({ command, output, partial, pending, actions }: CommandRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = output ? output.replace(/\n$/, "").split("\n") : []
	const visible = expanded ? lines : lines.slice(-COLLAPSED_LINES)
	const hidden = lines.length - visible.length

	return (
		<div className={`row command-row${pending ? " pending" : ""}`}>
			<div className="row-head static">
				<span className="row-chevron">$</span>
				<span className="row-detail mono">{command || "(empty command)"}</span>
				{partial ? <span className="spinner tiny" /> : null}
			</div>
			{lines.length > 0 ? (
				<div className="command-output">
					{hidden > 0 ? (
						<button className="link" onClick={() => setExpanded(true)} type="button">
							Show all {lines.length} lines ({hidden} hidden)
						</button>
					) : null}
					<pre className="code">{visible.join("\n")}</pre>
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
