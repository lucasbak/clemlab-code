import { useState } from "react"
import { describeCommand } from "./conversation"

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
	/**
	 * Detach the running command and let the agent continue ("Run in
	 * background"). Set only while this command is the one the turn is waiting
	 * on, so the action never appears on a finished row.
	 */
	onRunInBackground?: () => void
}

/**
 * A shell command as one step row: "Bash  Run the webview unit tests  8 lines ›".
 * The head carries the model's one-sentence summary of the command; when the
 * model sent none (older transcripts, other models) it shows what the assistant
 * said or thought just before the call, and only as a last resort a label
 * derived from the command line. Everything else — the full command and its
 * output — stays folded behind the head, so a long transcript stays scannable
 * and the details are one click away. Approvals stay in the webview footer, so
 * no inline Run/Reject buttons here — the one exception is a command the turn
 * is waiting on: it offers "Run in background", which leaves it running in the
 * terminal and lets the agent carry on with the output so far.
 */
export function CommandRow({ command, output, description, narration, partial, pending, onRunInBackground }: CommandRowProps) {
	const [expanded, setExpanded] = useState(false)
	const lines = output ? output.replace(/\n$/, "").split("\n") : []
	const hasOutput = lines.length > 0
	const label = description?.trim() || narration?.trim() || describeCommand(command) || command
	const hasDetails = hasOutput || command.trim().length > 0

	return (
		<div className={`row command-row${pending ? " pending" : ""}`}>
			<div className="row-head-line">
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
				{partial && onRunInBackground ? (
					<button
						className="row-inline-action"
						onClick={onRunInBackground}
						title="Leave this running in the terminal and let the agent continue"
						type="button">
						Run in background
					</button>
				) : null}
			</div>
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
