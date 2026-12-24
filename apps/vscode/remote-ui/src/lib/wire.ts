/**
 * Wire → domain decoding for the bridge's JSON frames.
 *
 * The bridge forwards ProtoBus responses with `JSON.stringify`, so protobuf enum
 * fields arrive as numbers: `type: 0` (ask) / `1` (say), `say: 10` (COMMAND_SAY),
 * `say: 12` (TOOL_SAY), `ask: 5` (TOOL). Everything in this app works with the
 * domain string unions from `@shared/ExtensionMessage`, exactly like the webview
 * after it runs `convertProtoToClineMessage` (src/shared/proto-conversions/
 * cline-message.ts). Without this decode every message falls through to the raw
 * `FallbackRow`, the pending-ask / completion checks never match, and the Stop
 * button stays visible after the agent has finished.
 *
 * The tables mirror `enum ClineMessageType`, `enum ClineAsk` and `enum ClineSay`
 * in `proto/cline/ui.proto`. The wire test cross-checks them against the proto
 * file and the host's own enum → string mapping, so a new enum member cannot
 * silently fall through.
 */
import type { ClineMessage } from "./conversation"

/** `enum ClineMessageType` — 0 = ASK, 1 = SAY. */
const MESSAGE_TYPE_BY_NUMBER: Record<number, "ask" | "say"> = { 0: "ask", 1: "say" }
const MESSAGE_TYPE_BY_NAME: Record<string, "ask" | "say"> = { ASK: "ask", SAY: "say" }

/** `enum ClineAsk` in proto/cline/ui.proto. */
const ASK_BY_NUMBER: Record<number, string> = {
	0: "followup",
	1: "plan_mode_respond",
	2: "command",
	3: "command_output",
	4: "completion_result",
	5: "tool",
	6: "api_req_failed",
	7: "resume_task",
	8: "resume_completed_task",
	9: "mistake_limit_reached",
	10: "browser_action_launch",
	11: "use_mcp_server",
	12: "new_task",
	13: "condense",
	14: "report_bug",
	15: "summarize_task",
	16: "act_mode_respond",
	17: "use_subagents",
}

const ASK_BY_NAME: Record<string, string> = {
	FOLLOWUP: "followup",
	PLAN_MODE_RESPOND: "plan_mode_respond",
	COMMAND: "command",
	COMMAND_OUTPUT: "command_output",
	COMPLETION_RESULT: "completion_result",
	TOOL: "tool",
	API_REQ_FAILED: "api_req_failed",
	RESUME_TASK: "resume_task",
	RESUME_COMPLETED_TASK: "resume_completed_task",
	MISTAKE_LIMIT_REACHED: "mistake_limit_reached",
	BROWSER_ACTION_LAUNCH: "browser_action_launch",
	USE_MCP_SERVER: "use_mcp_server",
	NEW_TASK: "new_task",
	CONDENSE: "condense",
	REPORT_BUG: "report_bug",
	SUMMARIZE_TASK: "summarize_task",
	ACT_MODE_RESPOND: "act_mode_respond",
	USE_SUBAGENTS: "use_subagents",
}

/** `enum ClineSay` in proto/cline/ui.proto (9, 27, 28 are reserved). */
const SAY_BY_NUMBER: Record<number, string> = {
	0: "task",
	1: "error",
	2: "api_req_started",
	3: "api_req_finished",
	4: "text",
	5: "reasoning",
	6: "completion_result",
	7: "user_feedback",
	8: "user_feedback_diff",
	10: "command",
	11: "command_output",
	12: "tool",
	13: "shell_integration_warning",
	14: "browser_action_launch",
	15: "browser_action",
	16: "browser_action_result",
	17: "mcp_server_request_started",
	18: "mcp_server_response",
	19: "mcp_notification",
	20: "use_mcp_server",
	21: "diff_error",
	22: "deleted_api_reqs",
	23: "clineignore_error",
	24: "checkpoint_created",
	25: "load_mcp_documentation",
	26: "info",
	30: "hook_status",
	31: "hook_output_stream",
	32: "command_permission_denied",
	33: "conditional_rules_applied",
	34: "subagent",
	35: "use_subagents",
	36: "subagent_usage",
	37: "compaction",
	38: "plan_completion_result",
}

const SAY_BY_NAME: Record<string, string> = {
	TASK: "task",
	ERROR: "error",
	API_REQ_STARTED: "api_req_started",
	API_REQ_FINISHED: "api_req_finished",
	TEXT: "text",
	REASONING: "reasoning",
	COMPLETION_RESULT_SAY: "completion_result",
	PLAN_COMPLETION_RESULT: "plan_completion_result",
	USER_FEEDBACK: "user_feedback",
	USER_FEEDBACK_DIFF: "user_feedback_diff",
	COMMAND_SAY: "command",
	COMMAND_OUTPUT_SAY: "command_output",
	TOOL_SAY: "tool",
	SHELL_INTEGRATION_WARNING: "shell_integration_warning",
	BROWSER_ACTION_LAUNCH_SAY: "browser_action_launch",
	BROWSER_ACTION: "browser_action",
	BROWSER_ACTION_RESULT: "browser_action_result",
	MCP_SERVER_REQUEST_STARTED: "mcp_server_request_started",
	MCP_SERVER_RESPONSE: "mcp_server_response",
	MCP_NOTIFICATION: "mcp_notification",
	USE_MCP_SERVER_SAY: "use_mcp_server",
	DIFF_ERROR: "diff_error",
	DELETED_API_REQS: "deleted_api_reqs",
	CLINEIGNORE_ERROR: "clineignore_error",
	COMMAND_PERMISSION_DENIED: "command_permission_denied",
	CHECKPOINT_CREATED: "checkpoint_created",
	LOAD_MCP_DOCUMENTATION: "load_mcp_documentation",
	INFO: "info",
	HOOK_STATUS: "hook_status",
	HOOK_OUTPUT_STREAM: "hook_output_stream",
	CONDITIONAL_RULES_APPLIED: "conditional_rules_applied",
	SUBAGENT_STATUS: "subagent",
	USE_SUBAGENTS_SAY: "use_subagents",
	SUBAGENT_USAGE: "subagent_usage",
	COMPACTION: "compaction",
}

const ASK_DOMAIN = new Set(Object.values(ASK_BY_NUMBER))
const SAY_DOMAIN = new Set(Object.values(SAY_BY_NUMBER))

/**
 * Decodes one enum field. Accepts the enum number the bridge sends, the proto
 * enum name (e.g. `"COMMAND_SAY"`, what `toJson` would emit) and a domain value
 * that is already decoded. Unknown strings pass through so a newer host can add
 * a row kind without the client dropping it.
 */
function decodeEnum(
	raw: unknown,
	byNumber: Record<number, string>,
	byName: Record<string, string>,
	domain: Set<string>,
): string | undefined {
	if (typeof raw === "number") {
		return byNumber[raw]
	}
	if (typeof raw !== "string" || raw.length === 0) {
		return undefined
	}
	if (domain.has(raw)) {
		return raw
	}
	return byName[raw.toUpperCase()] ?? raw
}

function decodeType(raw: unknown, hasAsk: boolean): "ask" | "say" {
	if (typeof raw === "number") {
		return MESSAGE_TYPE_BY_NUMBER[raw] ?? (hasAsk ? "ask" : "say")
	}
	if (typeof raw === "string" && raw.length > 0) {
		return MESSAGE_TYPE_BY_NAME[raw.toUpperCase()] ?? (hasAsk ? "ask" : "say")
	}
	return hasAsk ? "ask" : "say"
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value
	}
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value)
		return Number.isFinite(parsed) ? parsed : undefined
	}
	return undefined
}

function toStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined
	}
	const items = value.filter((item): item is string => typeof item === "string")
	return items.length > 0 ? items : undefined
}

/** Converts one wire message (`ClineMessage` proto JSON) into the domain shape. */
export function normalizeClineMessage(raw: unknown): ClineMessage {
	const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
	const hasAsk = source.ask !== undefined && source.ask !== null
	const message: ClineMessage = {
		ts: toNumber(source.ts) ?? 0,
		type: decodeType(source.type, hasAsk),
	}

	if (message.type === "ask") {
		const ask = decodeEnum(source.ask, ASK_BY_NUMBER, ASK_BY_NAME, ASK_DOMAIN)
		if (ask) {
			message.ask = ask
		}
	} else {
		const say = decodeEnum(source.say, SAY_BY_NUMBER, SAY_BY_NAME, SAY_DOMAIN)
		if (say) {
			message.say = say
		}
	}

	if (typeof source.text === "string" && source.text.length > 0) {
		message.text = source.text
	}
	if (typeof source.reasoning === "string" && source.reasoning.length > 0) {
		message.reasoning = source.reasoning
	}
	if (source.partial === true) {
		message.partial = true
	}
	const images = toStringArray(source.images)
	if (images) {
		message.images = images
	}
	const files = toStringArray(source.files)
	if (files) {
		message.files = files
	}
	const seq = toNumber(source.seq)
	if (seq !== undefined && seq !== 0) {
		message.seq = seq
	}
	const epoch = toNumber(source.epoch)
	if (epoch !== undefined && epoch !== 0) {
		message.epoch = epoch
	}
	// Wall clock of the row's first appearance (`ts` is an identity, not a time).
	const createdAt = toNumber(source.createdAt ?? source.created_at)
	if (createdAt !== undefined && createdAt !== 0) {
		message.createdAt = createdAt
	}
	const commandDescription = source.commandDescription ?? source.command_description
	if (typeof commandDescription === "string" && commandDescription.length > 0) {
		message.commandDescription = commandDescription
	}
	return message
}

/** Converts a list of wire messages, keeping order. */
export function normalizeClineMessages(raw: unknown): ClineMessage[] {
	if (!Array.isArray(raw)) {
		return []
	}
	return raw.map(normalizeClineMessage)
}
