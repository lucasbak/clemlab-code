import { memo, useState } from "react"
import { formatCompactionLabel, parseCompactionInfo } from "../../lib/compaction"
import {
	type ClineMessage,
	type ClineSayTool,
	type ClineSubagentUsageInfo,
	formatClockTime,
	parseApiReqInfo,
	parseCommandText,
	parseDiff,
	parseJson,
	parseSayTool,
	parseSubagentPrompts,
	parseSubagentStatus,
} from "../../lib/conversation"
import { AskRow } from "./AskRow"
import type { RowActions } from "./actions"
import { CommandRow } from "./CommandRow"
import { DiffView, diffSummaryText } from "./DiffView"
import { DividerRow } from "./DividerRow"
import { ErrorRow } from "./ErrorRow"
import { FallbackRow } from "./FallbackRow"
import { Markdown } from "./Markdown"
import { MessageMeta } from "./MessageMeta"
import { QuestionRow } from "./QuestionRow"
import { ReasoningRow } from "./ReasoningRow"
import { SubagentPromptsRow, SubagentStatusRow, SubagentUsageRow } from "./SubagentRow"
import { ToolRow } from "./ToolRow"

export interface MessageRowProps {
	message: ClineMessage
	/** True when this message is the ask the extension is blocked on. */
	pending?: boolean
	/**
	 * What the assistant said or thought just before this row's command, when
	 * the model sent no `description` (see `narrationMap`).
	 */
	narration?: string
	actions: RowActions
}

function baseName(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

/** Images and files the user attached to a prompt, shown under the bubble text. */
function UserAttachments({ images, files }: { images?: string[]; files?: string[] }) {
	const hasImages = (images?.length ?? 0) > 0
	const hasFiles = (files?.length ?? 0) > 0
	if (!hasImages && !hasFiles) {
		return null
	}
	return (
		<div className="user-attachments">
			{images?.map((src, index) => (
				<img
					alt={`Attachment ${index + 1}`}
					className="user-attachment-image"
					key={`${src.slice(-24)}-${index}`}
					src={src}
				/>
			))}
			{files?.map((path) => (
				<span className="attachment-chip static" key={path} title={path}>
					<span className="attachment-icon">▤</span>
					<span className="attachment-name ellipsis">{baseName(path)}</span>
				</span>
			))}
		</div>
	)
}

// A prompt longer than this many lines (or characters) starts collapsed, with a
// chevron in the bubble to open it — the redesign's long-prompt affordance.
const USER_PROMPT_COLLAPSE_LINES = 8
const USER_PROMPT_COLLAPSE_CHARS = 600

/** The user's prompt: a right-aligned bubble with the clock time under it. */
function UserRow({ message }: { message: ClineMessage }) {
	const text = message.text ?? ""
	const collapsible = text.length > USER_PROMPT_COLLAPSE_CHARS || text.split("\n").length > USER_PROMPT_COLLAPSE_LINES
	const [open, setOpen] = useState(!collapsible)
	const collapsed = collapsible && !open
	const time = formatClockTime(message.createdAt)
	return (
		<div className="row user-row">
			<div className={`user-bubble${collapsible ? " has-toggle" : ""}${collapsed ? " collapsed" : ""}`}>
				<Markdown text={text} />
				<UserAttachments files={message.files} images={message.images} />
				{collapsible ? (
					<button
						aria-expanded={open}
						aria-label={open ? "Collapse prompt" : "Expand prompt"}
						className="user-expand"
						onClick={() => setOpen((value) => !value)}
						title={open ? "Collapse" : "Expand"}
						type="button">
						{open ? "⌃" : "⌄"}
					</button>
				) : null}
			</div>
			{time ? <span className="user-time">{time}</span> : null}
		</div>
	)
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

function SayRow({ message, pending, narration, actions }: MessageRowProps) {
	const text = message.text
	const partial = message.partial
	switch (message.say) {
		case "text": {
			// The model streams an empty text block ("\n\n") ahead of most tool
			// calls; rendering it leaves a bare "just now · copy" line between steps.
			if (!partial && !text?.trim()) {
				return null
			}
			return (
				<div className="row text-row">
					<Markdown text={text ?? ""} />
					{partial ? null : <MessageMeta createdAt={message.createdAt} text={text ?? ""} />}
				</div>
			)
		}
		case "task":
		case "user_feedback":
			return <UserRow message={message} />
		case "reasoning":
			return <ReasoningRow partial={partial} text={text} />
		case "tool": {
			const tool = parseSayTool(message)
			return tool ? (
				<ToolRow actions={actions} partial={partial} pending={pending} tool={tool} />
			) : (
				<FallbackRow label="tool" text={text} />
			)
		}
		case "command": {
			const { command, output } = parseCommandText(text)
			return (
				<CommandRow
					actions={actions}
					command={command}
					description={message.commandDescription}
					narration={narration}
					onRunInBackground={actions.onProceedWhileRunning}
					output={output}
					partial={partial}
					pending={pending}
				/>
			)
		}
		case "command_output":
			return <pre className="code row">{text}</pre>
		case "use_subagents":
			return <SubagentPromptsRow actions={actions} pending={pending} prompts={parseSubagentPrompts(text)} />
		case "subagent": {
			const status = parseSubagentStatus(message)
			return status ? <SubagentStatusRow actions={actions} status={status} /> : <FallbackRow label="subagent" text={text} />
		}
		case "subagent_usage": {
			const usage = parseJson<ClineSubagentUsageInfo>(text)
			return usage ? <SubagentUsageRow usage={usage} /> : null
		}
		case "api_req_started":
		case "api_req_finished": {
			// Consecutive api_req rows are folded by the transcript list; one only
			// surfaces here when it carries a failure or cancellation.
			const info = parseApiReqInfo(message)
			if (info?.streamingFailedMessage) {
				return <ErrorRow actions={actions} text={JSON.stringify({ message: info.streamingFailedMessage })} />
			}
			if (info?.cancelReason) {
				return <DividerRow label={`Request cancelled: ${info.cancelReason}`} tone="error" />
			}
			return null
		}
		case "completion_result":
		case "plan_completion_result":
			return (
				<div className="row text-row completion">
					<div className="completion-badge">Task completed</div>
					<Markdown text={text ?? ""} />
					{partial ? null : <MessageMeta createdAt={message.createdAt} text={text ?? ""} />}
				</div>
			)
		case "error":
			return <ErrorRow actions={actions} text={text} />
		case "diff_error":
		case "clineignore_error":
			return <ErrorRow actions={actions} text={text} />
		case "user_feedback_diff":
			return <FeedbackDiffRow text={text} />
		case "load_mcp_documentation":
			return <DividerRow label="Loading MCP documentation" />
		case "mcp_notification":
			return <DividerRow label={text ? `MCP notification: ${text}` : "MCP notification"} />
		case "hook_output_stream":
			// Folded into the matching hook_status row, as in the sidebar.
			return null
		case "compaction": {
			const info = parseCompactionInfo(text)
			if (!info) {
				return <DividerRow label="Conversation compacted" />
			}
			const label = formatCompactionLabel(info)
			return <DividerRow label={info.status === "started" ? `${label}…` : label} />
		}
		case "condense":
			return <DividerRow label="Context condensed" />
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

function AskMessageRow({ message, pending, narration, actions }: MessageRowProps) {
	const ask = message.ask ?? "unknown"
	const text = message.text
	switch (ask) {
		case "tool": {
			const tool = parseSayTool(message)
			return tool ? (
				<ToolRow actions={actions} pending={pending} tool={tool} />
			) : (
				<AskRow actions={actions} ask={ask} pending={pending} text={text} />
			)
		}
		case "command": {
			const { command, output } = parseCommandText(text)
			return (
				<CommandRow
					actions={actions}
					command={command}
					description={message.commandDescription}
					narration={narration}
					output={output}
					pending={pending}
				/>
			)
		}
		case "use_subagents":
			return <SubagentPromptsRow actions={actions} pending={pending} prompts={parseSubagentPrompts(text)} />
		case "api_req_failed":
			return <ErrorRow actions={actions} pending={pending} text={text} />
		case "followup":
		case "plan_mode_respond":
		case "act_mode_respond":
			return <QuestionRow actions={actions} ask={ask} pending={pending} text={text} />
		case "completion_result":
			// The SDK turn-final ask carries no text: the completion row above already
			// holds the answer, so an empty row would only draw a stray timestamp under
			// it ("1 hour ago" twice in a row).
			if (!text?.trim()) {
				return pending ? (
					<div className="row text-row">
						<div className="pending-hint">Waiting for your reply</div>
					</div>
				) : null
			}
			return (
				<div className="row text-row">
					<Markdown text={text ?? ""} />
					{pending ? <div className="pending-hint">Waiting for your reply</div> : null}
				</div>
			)
		default:
			return <AskRow actions={actions} ask={ask} pending={pending} text={text} />
	}
}

/**
 * Memoized: the transcript re-renders on every streamed partial, and re-parsing
 * the markdown of every earlier message on each chunk is what made typing lag on
 * a phone with a long conversation. Unchanged messages keep their object
 * identity (see mergeMessages / mergeFetchedMessages), so the memo holds.
 */
export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
	return props.message.type === "ask" ? <AskMessageRow {...props} /> : <SayRow {...props} />
})
