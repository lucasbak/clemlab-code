import { useState } from "react"
import { describeCommand } from "./conversation"

interface CommandRowProps {
	command: string
	output: string
	/** The model's own sentence for what the command does and why. */
	description?: string
	partial?: boolean
	pending?: boolean
}

/**
 * A shell command as one step row: "Bash  Run the webview unit tests  8 lines ›".
 * The head carries the model's one-sentence summary of the command; when the
 * model sent none (older transcripts, other models) it falls back to a label
 * derived from the command line. Everything else — the full command and its
 * output — stays folded behind the head, so a long transcript stays scannable
 * and the details are one click away. Approvals stay in the webview footer, so
 * no inline Run/Reject buttons here.
 */
export function CommandRow({ command, output, description, partial, pending }: CommandRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = output ? output.replace(/\n$/, "").split("\n") : []
	const hasOutput = lines.length > 0
	const label = description?.trim() || describeCommand(command) || command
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
