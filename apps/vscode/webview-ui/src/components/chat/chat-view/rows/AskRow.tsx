import type { RowActions } from "./actions"
import { parseJson, planForAsk } from "./conversation"
import { Markdown } from "./Markdown"

interface AskRowProps {
	ask: string
	text: string | undefined
	pending?: boolean
	actions?: RowActions
}

const ASK_TITLES: Record<string, string> = {
	browser_action_launch: "Use the browser",
	use_mcp_server: "Use an MCP tool",
	mistake_limit_reached: "Too many mistakes",
	condense: "Condense the conversation",
	summarize_task: "Summarize the task",
	new_task: "Start a new task",
	resume_task: "Resume the task",
	resume_completed_task: "Resume the completed task",
	command_output: "Command output",
}

/** Turns the ask payload into readable text: JSON payloads are pretty-printed. */
function renderBody(ask: string, text: string | undefined): string {
	const trimmed = text?.trim() ?? ""
	if (!trimmed) {
		return ""
	}
	if (ask === "use_mcp_server") {
		const parsed = parseJson<{ serverName?: string; toolName?: string; arguments?: string }>(trimmed)
		if (parsed) {
			const header = `**${parsed.serverName ?? "server"}** → \`${parsed.toolName ?? "tool"}\``
			const args = parsed.arguments ? `\n\n\`\`\`json\n${parsed.arguments}\n\`\`\`` : ""
			return `${header}${args}`
		}
	}
	return trimmed
}

/**
 * A pending ask rendered as a transcript row: its title, its payload, and —
 * while it is the ask the extension is blocked on — the approve/reject pair.
 * The same answer is available from the footer buttons.
 */
export function AskRow({ ask, text, pending, actions }: AskRowProps) {
	const plan = planForAsk(ask)
	const title = ASK_TITLES[ask] ?? ask.replace(/_/g, " ")
	const body = renderBody(ask, text)

	return (
		<div className={`row ask-row${pending ? " pending" : ""}`}>
			<div className="ask-title">{title}</div>
			{body ? <Markdown text={body} /> : null}
			{pending && plan.kind !== "text" && actions?.onRespond ? (
				<div className="row-actions">
					<button
						className="primary"
						disabled={actions.busy}
						onClick={() => actions.onRespond?.("yesButtonClicked")}
						type="button">
						{plan.yesLabel ?? "Yes"}
					</button>
					{plan.noLabel ? (
						<button
							className="danger"
							disabled={actions.busy}
							onClick={() => actions.onRespond?.("noButtonClicked")}
							type="button">
							{plan.noLabel}
						</button>
					) : null}
				</div>
			) : null}
		</div>
	)
}
