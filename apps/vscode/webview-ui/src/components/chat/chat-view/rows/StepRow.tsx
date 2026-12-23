import type { ClineMessage } from "@shared/ExtensionMessage"
import { memo } from "react"
import { CommandRow } from "./CommandRow"
import {
	type ClineSubagentUsageInfo,
	parseCommandText,
	parseJson,
	parseSayTool,
	parseSubagentPrompts,
	parseSubagentStatus,
} from "./conversation"
import { DividerRow } from "./DividerRow"
import { FallbackRow } from "./FallbackRow"
import { SubagentPromptsRow, SubagentStatusRow, SubagentUsageRow } from "./SubagentRow"
import { ToolRow } from "./ToolRow"
import "./rows.css"

/**
 * `say` kinds the step-row renderer owns — the compact "Bash  cmd  6 lines ›"
 * rows of the paired remote UI.
 *
 * Deliberately NOT ported yet: `text` / `completion_result` (quote + copy +
 * view-changes affordances), `user_feedback` (edit-and-regenerate), `error`
 * (retry), `reasoning` (the streaming/waiting loader shares its row),
 * `compaction` / `cloud_provisioning` (live progress). Those keep rendering
 * through ChatRow until they are ported, so no affordance is lost in the
 * meantime.
 */
const STEP_ROW_SAYS = new Set([
	"tool",
	"command",
	"command_output",
	"use_subagents",
	"subagent",
	"subagent_usage",
	"load_mcp_documentation",
	"mcp_notification",
	"hook_status",
	"info",
])

export function isStepRowMessage(message: ClineMessage): boolean {
	return message.type === "say" && STEP_ROW_SAYS.has(message.say ?? "")
}

/**
 * Renders one `say` message as a step row. Only called for messages where
 * `isStepRowMessage` is true; anything else falls back to ChatRow.
 */
export const StepRow = memo(function StepRow({ message }: { message: ClineMessage }) {
	const text = message.text
	const partial = message.partial
	switch (message.say) {
		case "tool": {
			const tool = parseSayTool(message)
			return tool ? <ToolRow partial={partial} tool={tool} /> : <FallbackRow label="tool" text={text} />
		}
		case "command": {
			const { command, output } = parseCommandText(text)
			return <CommandRow command={command} output={output} partial={partial} />
		}
		case "command_output":
			return <pre className="code row">{text}</pre>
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
		case "load_mcp_documentation":
			return <DividerRow label="Loading MCP documentation" />
		case "mcp_notification":
			return <DividerRow label={text ? `MCP notification: ${text}` : "MCP notification"} />
		case "info":
			return <DividerRow label={text || "Info"} />
		case "hook_status": {
			const parsed = parseJson<{ hookName?: string; status?: string; message?: string }>(text)
			const label = parsed
				? `Hook ${parsed.hookName ?? ""}${parsed.status ? `: ${parsed.status}` : ""}${parsed.message ? ` — ${parsed.message}` : ""}`
				: (text ?? "Hook")
			return <DividerRow label={label} />
		}
		default:
			return <FallbackRow label={message.say ?? "unknown"} text={text} />
	}
})
