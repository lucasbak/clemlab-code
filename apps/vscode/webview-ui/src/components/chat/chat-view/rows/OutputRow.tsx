import { useState } from "react"

interface OutputRowProps {
	text: string | undefined
	/** True while the command is still producing output. */
	running?: boolean
}

/**
 * A command's output on its own — a streaming foreground command, or the
 * `ask: "command_output"` that holds the turn while it runs. Folded behind one
 * line ("Output  212 lines ›") so a running command does not flood the
 * transcript; the command it belongs to is the row right above, and the full
 * output is one click away.
 */
export function OutputRow({ text, running }: OutputRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = text ? text.replace(/\n$/, "").split("\n") : []
	const hasOutput = lines.length > 0

	return (
		<div className="row command-row">
			<button
				aria-expanded={hasOutput ? expanded : undefined}
				className="row-head"
				disabled={!hasOutput}
				onClick={() => setExpanded((value) => !value)}
				title="Command output"
				type="button">
				<span className="row-verb">Output</span>
				{running ? <span className="spinner tiny" /> : null}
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
