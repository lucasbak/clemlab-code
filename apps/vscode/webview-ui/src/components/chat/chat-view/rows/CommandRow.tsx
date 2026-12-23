import { useState } from "react"
import { describeCommand } from "./conversation"

interface CommandRowProps {
	command: string
	output: string
	partial?: boolean
	pending?: boolean
}

/**
 * A shell command as one step row: "Bash  bunx biome lint  8 lines ›". The head
 * carries a short description of the command (the model sends no description
 * field, so it is derived from the command line) and everything else — the full
 * command and its output — stays folded behind it, so a long transcript stays
 * scannable and the details are one click away. Approvals stay in the webview
 * footer, so no inline Run/Reject buttons here.
 */
export function CommandRow({ command, output, partial, pending }: CommandRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = output ? output.replace(/\n$/, "").split("\n") : []
	const hasOutput = lines.length > 0
	const description = describeCommand(command) || command
	const hasDetails = hasOutput || command.trim().length > 0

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
				<span className="row-detail">{description || "(empty command)"}</span>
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
					{command.trim().length > 0 ? (
						<>
							<span className="command-output-label">Command</span>
							<pre className="code command-line">{command}</pre>
						</>
					) : null}
					{hasOutput ? (
						<>
							<span className="command-output-label">Output</span>
							<pre className="code">{lines.join("\n")}</pre>
						</>
					) : null}
				</div>
			) : null}
		</div>
	)
}
