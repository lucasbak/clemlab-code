import type { ClineMessage } from "@shared/ExtensionMessage"
import { memo, useState } from "react"
import { formatCompactionLabel, parseCompactionInfo } from "@/components/chat/compaction"
import { AgentStatusLine } from "./AgentStatusLine"
import { AskRow } from "./AskRow"
import type { RowActions } from "./actions"
import { CommandRow } from "./CommandRow"
import {
	type ClineSayTool,
	type ClineSubagentUsageInfo,
	parseApiReqInfo,
	parseCommandText,
	parseDiff,
	parseJson,
	parseSayTool,
	parseSubagentPrompts,
	parseSubagentStatus,
} from "./conversation"
import { DiffView, diffSummaryText } from "./DiffView"
import { DividerRow } from "./DividerRow"
import { ErrorRow } from "./ErrorRow"
import { FallbackRow } from "./FallbackRow"
import { OutputRow } from "./OutputRow"
import { QuestionRow } from "./QuestionRow"
import { ReasoningRow } from "./ReasoningRow"
import "./rows.css"
import { SubagentPromptsRow, SubagentStatusRow, SubagentUsageRow } from "./SubagentRow"
import { TextRow } from "./TextRow"
import { ToolRow } from "./ToolRow"
import { UserRow } from "./UserRow"
import { WAITING_ROW_TS } from "./waitingRow"

export interface StepRowProps {
	message: ClineMessage
	/** True when this message is the ask the extension is blocked on. */
	pending?: boolean
	/** True for the last row in the transcript. */
	isLast?: boolean
	actions?: RowActions
	/** True when a workspace checkpoint exists for this prompt (Reset code). */
	canRestoreWorkspace?: boolean
	/** Offer "View changes" on the completion row. */
	showViewChanges?: boolean
	/**
	 * What the assistant said or thought just before this row's command, when
	 * the model sent no `description` (see `narrationMap`).
	 */
	narration?: string
}

function baseName(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

/** A diff the user edited into the conversation (`say: "user_feedback_diff"`). */
function FeedbackDiffRow({ text }: { text: string | undefined }) {
	const [open, setOpen] = useState(false)
	const tool = parseJson<ClineSayTool>(text ?? "")
	const lines = parseDiff(tool?.diff)
	if (lines.length === 0) {
		return <FallbackRow label="user_feedback_diff" text={text} />
	}
	return (
		<div className="row tool-row">
			<button aria-expanded={open} className="row-head" onClick={() => setOpen((value) => !value)} type="button">
				<span className="row-verb">Edited</span>
				{tool?.path ? <span className="row-detail mono">{baseName(tool.path)}</span> : null}
				<span className="row-stats mono">{diffSummaryText(lines)}</span>
				<span className="row-chevron">{open ? "⌄" : "›"}</span>
			</button>
			{open ? <DiffView lines={lines} /> : null}
		</div>
	)
}

function SayRow({ message, isLast, actions, canRestoreWorkspace, showViewChanges, narration }: StepRowProps) {
	const text = message.text
	const partial = message.partial
	switch (message.say) {
		case "text":
			// The model streams an empty text block ("\n\n") ahead of most tool
			// calls; rendering it leaves a bare "just now · copy" line between steps.
			if (!partial && !text?.trim()) {
				return null
			}
			return <TextRow createdAt={message.createdAt} onSetQuote={actions?.onSetQuote} partial={partial} text={text} />
		case "task":
		case "user_feedback":
			return <UserRow canRestoreWorkspace={canRestoreWorkspace} message={message} messageTs={message.ts} />
		case "reasoning":
			return <ReasoningRow partial={partial} text={text} />
		case "tool": {
			const tool = parseSayTool(message)
			return tool ? <ToolRow partial={partial} tool={tool} /> : <FallbackRow label="tool" text={text} />
		}
		case "command": {
			const { command, output } = parseCommandText(text)
			return (
				<CommandRow
					command={command}
					description={message.commandDescription}
					narration={narration}
					onRunInBackground={actions?.onProceedWhileRunning}
					output={output}
					partial={partial}
				/>
			)
		}
		case "command_output":
			return <OutputRow text={text} />
		case "use_subagents":
			return <SubagentPromptsRow prompts={parseSubagentPrompts(text)} />
		case "subagent": {
			const status = parseSubagentStatus(message)
			return status ? <SubagentStatusRow status={status} /> : <FallbackRow label="subagent" text={text} />
		}
		case "subagent_usage": {
			const usage = parseJson<ClineSubagentUsageInfo>(text)
			return usage ? <SubagentUsageRow usage={usage} /> : null
		}
		case "api_req_started":
		case "api_req_finished": {
			// Model-call rows are absorbed by the action run they produced; one only
			// surfaces here when it carries a failure or a cancellation.
			const info = parseApiReqInfo(message)
			if (info?.streamingFailedMessage) {
				return <ErrorRow text={JSON.stringify({ message: info.streamingFailedMessage })} />
			}
			if (info?.cancelReason) {
				return <DividerRow label={`Request cancelled: ${info.cancelReason}`} tone="error" />
			}
			return null
		}
		case "completion_result":
		case "plan_completion_result":
			return (
				<TextRow
					completion
					createdAt={message.createdAt}
					onSetQuote={actions?.onSetQuote}
					partial={partial}
					showViewChanges={isLast === true && showViewChanges === true}
					text={text}
				/>
			)
		case "error":
		case "diff_error":
		case "clineignore_error":
			return <ErrorRow actions={actions} text={text} />
		case "user_feedback_diff":
			return <FeedbackDiffRow text={text} />
		case "load_mcp_documentation":
			return <DividerRow label="Loading MCP documentation" />
		case "mcp_notification":
			return <DividerRow label={text ? `MCP notification: ${text}` : "MCP notification"} />
		case "compaction": {
			const info = parseCompactionInfo(text)
			if (!info) {
				return <DividerRow label="Conversation compacted" />
			}
			const label = formatCompactionLabel(info)
			return <DividerRow label={info.status === "started" ? `${label}…` : label} />
		}
		case "shell_integration_warning":
		case "shell_integration_warning_with_suggestion":
			return <DividerRow label="Shell integration unavailable" />
		case "info":
			return <DividerRow label={text || "Info"} />
		case "hook_status": {
			const parsed = parseJson<{ hookName?: string; status?: string; message?: string }>(text)
			const label = parsed
				? `Hook ${parsed.hookName ?? ""}${parsed.status ? `: ${parsed.status}` : ""}${parsed.message ? ` — ${parsed.message}` : ""}`
				: (text ?? "Hook")
			return <DividerRow label={label} />
		}
		case "use_mcp_server": {
			const parsed = parseJson<{ serverName?: string; toolName?: string }>(text)
			return <DividerRow label={parsed ? `MCP · ${parsed.serverName ?? "?"}/${parsed.toolName ?? "?"}` : "MCP tool"} />
		}
		case "browser_action":
		case "browser_action_launch":
		case "browser_action_result": {
			const parsed = parseJson<{ action?: string }>(text)
			return <DividerRow label={parsed?.action ? `Browser · ${parsed.action}` : "Browser action"} />
		}
		case "hook_output_stream":
		case "mcp_server_request_started":
		case "mcp_server_response":
		case "checkpoint_created":
		case "deleted_api_reqs":
		case "conditional_rules_applied":
			return null
		default:
			return <FallbackRow label={message.say ?? "unknown"} text={text} />
	}
}

function AskMessageRow({ message, pending, actions, narration }: StepRowProps) {
	const ask = message.ask ?? "unknown"
	const text = message.text
	switch (ask) {
		case "tool": {
			const tool = parseSayTool(message)
			return tool ? (
				<ToolRow pending={pending} tool={tool} />
			) : (
				<AskRow actions={actions} ask={ask} pending={pending} text={text} />
			)
		}
		case "command": {
			const { command, output } = parseCommandText(text)
			return (
				<CommandRow
					command={command}
					description={message.commandDescription}
					narration={narration}
					output={output}
					pending={pending}
				/>
			)
		}
		case "use_subagents":
			return <SubagentPromptsRow prompts={parseSubagentPrompts(text)} />
		case "command_output":
			return <OutputRow running={pending} text={text} />
		case "api_req_failed":
		case "mistake_limit_reached":
			return <ErrorRow actions={actions} pending={pending} text={text} />
		case "followup":
		case "plan_mode_respond":
		case "act_mode_respond":
			return <QuestionRow actions={actions} ask={ask} pending={pending} text={text} />
		case "completion_result":
			// The SDK turn-final ask carries no text: the completion box above already
			// holds the answer, so an empty row would only draw a bare timestamp under
			// it ("1 hour ago" twice in a row).
			if (!text?.trim()) {
				return pending ? (
					<div className="row text-row">
						<div className="pending-hint">Waiting for your reply</div>
					</div>
				) : null
			}
			return (
				<TextRow
					createdAt={message.createdAt}
					onSetQuote={actions?.onSetQuote}
					pendingHint={pending ? "Waiting for your reply" : undefined}
					text={text}
				/>
			)
		default:
			return <AskRow actions={actions} ask={ask} pending={pending} text={text} />
	}
}

/**
 * Renders one transcript message as a compact row (the paired remote UI's
 * design): step rows, prose, the user bubble, errors, asks and dividers.
 * Memoized: the transcript re-renders on every streamed partial, and re-parsing
 * the markdown of every earlier message on each chunk is what makes a long
 * conversation lag.
 */
export const StepRow = memo(function StepRow(props: StepRowProps) {
	// The waiting placeholder is not a message: it is the live agent status line.
	if (props.message.ts === WAITING_ROW_TS) {
		return <AgentStatusLine />
	}
	return props.message.type === "ask" ? <AskMessageRow {...props} /> : <SayRow {...props} />
})
