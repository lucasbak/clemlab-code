import { useState } from "react"

interface CommandRowProps {
	command: string
	output: string
	partial?: boolean
	pending?: boolean
}

/**
 * A shell command as one step row: "Bash  git status  6 lines ›". Output stays
 * collapsed behind the row head (as in the paired remote UI) so a long
 * transcript stays scannable; clicking the row opens the full output. Approvals
 * stay in the webview footer, so no inline Run/Reject buttons here.
 */
export function CommandRow({ command, output, partial, pending }: CommandRowProps) {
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
		</div>
	)
}
