/**
 * Payload parsers and formatters for the transcript rows, ported from the paired
 * remote UI (`remote-ui/src/lib/conversation.ts`). The transcript stores JSON in
 * `text` for most row kinds, so every row decodes its own payload here instead of
 * re-parsing inline.
 */
import type { ClineMessage } from "@shared/ExtensionMessage"

/** `say:"command"` uses this marker to separate the command from its output. */
export const COMMAND_OUTPUT_MARKER = "\nOutput:"

export interface ClineSayTool {
	tool: string
	path?: string
	diff?: string
	content?: string
	regex?: string
	filePattern?: string
	readLineStart?: number
	readLineEnd?: number
	startLineNumbers?: number[]
	operationIsLocatedInWorkspace?: boolean
}

export interface ClineApiReqInfo {
	request?: string
	tokensIn?: number
	tokensOut?: number
	cacheWrites?: number
	cacheReads?: number
	cost?: number
	cancelReason?: string
	streamingFailedMessage?: string
}

export type SubagentStatus = "pending" | "running" | "completed" | "failed"

export interface SubagentStatusItem {
	index: number
	prompt: string
	status: SubagentStatus
	toolCalls: number
	inputTokens: number
	outputTokens: number
	totalCost: number
	contextTokens: number
	contextWindow: number
	contextUsagePercentage: number
	latestToolCall?: string
	result?: string
	error?: string
}

export interface ClineSaySubagentStatus {
	status: "running" | "completed" | "failed"
	total: number
	completed: number
	successes: number
	failures: number
	toolCalls: number
	inputTokens: number
	outputTokens: number
	contextWindow: number
	maxContextTokens: number
	maxContextUsagePercentage: number
	items: SubagentStatusItem[]
}

/** `say:"subagent_usage"` payload. */
export interface ClineSubagentUsageInfo {
	source: string
	tokensIn: number
	tokensOut: number
	cacheWrites?: number
	cacheReads?: number
	cost?: number
}

export interface DiffLine {
	kind: "add" | "remove" | "context" | "hunk"
	text: string
}

export interface ApiReqTotals {
	calls: number
	tokensIn: number
	tokensOut: number
	cost: number
}

export function parseJson<T>(text: string | undefined | null): T | null {
	if (!text) {
		return null
	}
	try {
		const parsed = JSON.parse(text) as unknown
		return parsed && typeof parsed === "object" ? (parsed as T) : null
	} catch {
		return null
	}
}

export function parseSayTool(message: ClineMessage): ClineSayTool | null {
	const parsed = parseJson<ClineSayTool>(message.text)
	return parsed && typeof parsed.tool === "string" ? parsed : null
}

export function parseApiReqInfo(message: ClineMessage): ClineApiReqInfo | null {
	return parseJson<ClineApiReqInfo>(message.text)
}

export function parseSubagentStatus(message: ClineMessage): ClineSaySubagentStatus | null {
	const parsed = parseJson<ClineSaySubagentStatus>(message.text)
	return parsed && Array.isArray(parsed.items) ? parsed : null
}

export function parseSubagentPrompts(text: string | undefined): string[] {
	const parsed = parseJson<{ prompts?: unknown }>(text)
	if (!parsed || !Array.isArray(parsed.prompts)) {
		return []
	}
	return parsed.prompts.filter((prompt): prompt is string => typeof prompt === "string")
}

export function parseCommandText(text: string | undefined): { command: string; output: string } {
	if (!text) {
		return { command: "", output: "" }
	}
	const markerIndex = text.indexOf(COMMAND_OUTPUT_MARKER)
	if (markerIndex === -1) {
		return { command: text, output: "" }
	}
	const command = text.slice(0, markerIndex)
	const output = text.slice(markerIndex + COMMAND_OUTPUT_MARKER.length).replace(/^\n/, "")
	return { command, output }
}

/** Leading plumbing that says nothing about what a command does. */
const COMMAND_WRAPPERS = new Set(["timeout", "env", "nohup", "sudo", "command", "nice", "time", "cd"])

const DESCRIPTION_MAX_CHARS = 64

function baseName(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

/** Quotes around an argument say nothing about the action. */
function stripQuotes(token: string): string {
	return token.replace(/^['"`]+|['"`]+$/g, "")
}

/**
 * A short, readable fallback label for a shell command when the model sent no
 * `description` (older transcripts, other models): the raw line is mostly noise
 * — an absolute `cd`, a timeout, a flag wall — so derive the label from the
 * meaningful part instead: the last segment of the chain, minus wrappers and
 * flags: `bunx biome lint`, `git commit`, `npm test`. A bare program name is
 * not a summary, so when the flags arrive before any operand the first real
 * argument is kept: `head -5 app.log` → `head app.log`. The full command stays
 * one click away. Never used over the model's own sentence
 * (`commandDescription`).
 */
export function describeCommand(command: string | undefined): string {
	const firstLine =
		(command ?? "")
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0)
			?.replace(/^`+|`+$/g, "") ?? ""
	if (!firstLine) {
		return ""
	}
	const segments = firstLine
		.split(/&&|\|\||;|\|/)
		.map((segment) => segment.trim())
		.filter(Boolean)
	const segment = segments.at(-1) ?? firstLine
	const words: string[] = []
	for (const token of segment.split(/\s+/).filter(Boolean)) {
		if (words.length === 0) {
			// Leading plumbing: `FOO=bar`, `timeout 120`, `env`, `sudo`.
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || COMMAND_WRAPPERS.has(token) || /^\d+[smhd]?$/.test(token)) {
				continue
			}
			words.push(baseName(token))
			continue
		}
		if (token.startsWith("-") || /^[|<>]/.test(token) || token.includes("=")) {
			// A flag wall says nothing about the action. Once the label already
			// reads as an action (`git commit`) it is the end of the story;
			// while it is still just a program name (`head`) keep scanning past
			// the flags for the operand that makes the row meaningful.
			if (words.length >= 2) {
				break
			}
			continue
		}
		const argument = stripQuotes(token)
		// Flag values (`-n 20`, `-n '1,12p'`) are operands of the flag, not the
		// action the command performs.
		if (!argument || /^[\d.,]+[a-z]?$/i.test(argument)) {
			continue
		}
		words.push(argument)
		if (words.length >= 3) {
			break
		}
	}
	const label = words.length > 0 ? words.join(" ") : segment
	return label.length > DESCRIPTION_MAX_CHARS ? `${label.slice(0, DESCRIPTION_MAX_CHARS - 1)}…` : label
}

const SEARCH_HEADER = "------- SEARCH"
const REPLACE_DIVIDER = "======="
const REPLACE_HEADER = "+++++++ REPLACE"

/** Decodes `ClineSayTool.diff` (SEARCH/REPLACE blocks, or unified-diff lines). */
export function parseDiff(diff: string | undefined): DiffLine[] {
	if (!diff) {
		return []
	}
	const out: DiffLine[] = []
	let mode: "context" | "remove" | "add" = "context"
	for (const line of diff.split("\n")) {
		if (line.startsWith(SEARCH_HEADER)) {
			mode = "remove"
			continue
		}
		if (line.startsWith(REPLACE_HEADER)) {
			mode = "add"
			continue
		}
		if (line === REPLACE_DIVIDER) {
			mode = "add"
			continue
		}
		if (line.startsWith("@@")) {
			out.push({ kind: "hunk", text: line })
			continue
		}
		if (line.startsWith("+++") || line.startsWith("---")) {
			continue
		}
		if (mode === "context" && (line.startsWith("+") || line.startsWith("-"))) {
			out.push({ kind: line.startsWith("+") ? "add" : "remove", text: line.slice(1) })
			continue
		}
		out.push({ kind: mode, text: line })
	}
	return out
}

export function diffStats(lines: DiffLine[]): { adds: number; removes: number } {
	let adds = 0
	let removes = 0
	for (const line of lines) {
		if (line.kind === "add") {
			adds++
		} else if (line.kind === "remove") {
			removes++
		}
	}
	return { adds, removes }
}

export function aggregateApiReqs(messages: ClineMessage[]): ApiReqTotals {
	const totals: ApiReqTotals = { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0 }
	for (const message of messages) {
		if (message.type !== "say" || message.say !== "api_req_started") {
			continue
		}
		const info = parseApiReqInfo(message)
		if (!info) {
			continue
		}
		totals.calls++
		totals.tokensIn += info.tokensIn ?? 0
		totals.tokensOut += info.tokensOut ?? 0
		totals.cost += info.cost ?? 0
	}
	return totals
}

export function formatTokens(count: number | undefined): string {
	const value = count ?? 0
	if (value >= 1_000_000) {
		return `${(value / 1_000_000).toFixed(1)}M`
	}
	if (value >= 1_000) {
		return `${Math.round(value / 1_000)}k`
	}
	return `${value}`
}

export function formatCost(cost: number | undefined): string {
	const value = cost ?? 0
	if (value === 0) {
		return "$0"
	}
	if (value < 0.01) {
		return `$${value.toFixed(4)}`
	}
	return `$${value.toFixed(2)}`
}

/**
 * Relative "when" label for a transcript row. Takes the row's WALL CLOCK
 * (`ClineMessage.createdAt`), never its `ts`: `ts` is a message identity minted
 * by the host's counter (seeded at host boot), so reading it as a time would
 * label every new message with the host's uptime.
 */
export function formatRelativeTime(ts: number | undefined, now: number = Date.now()): string {
	if (!ts || !Number.isFinite(ts)) {
		return ""
	}
	const seconds = Math.max(0, Math.round((now - ts) / 1000))
	if (seconds < 45) {
		return "just now"
	}
	const minutes = Math.max(1, Math.round(seconds / 60))
	if (minutes < 60) {
		return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`
	}
	const hours = Math.round(minutes / 60)
	if (hours < 24) {
		return hours === 1 ? "1 hour ago" : `${hours} hours ago`
	}
	const days = Math.round(hours / 24)
	if (days < 30) {
		return days === 1 ? "1 day ago" : `${days} days ago`
	}
	try {
		return new Date(ts).toLocaleDateString()
	} catch {
		return ""
	}
}

export function formatClockTime(ts: number | undefined): string {
	if (!ts || !Number.isFinite(ts)) {
		return ""
	}
	try {
		return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
	} catch {
		return ""
	}
}

// ---------------------------------------------------------------------------
// Ask payloads
// ---------------------------------------------------------------------------

/** Payload of `ask: "followup"` (the SDK's ask_question tool). */
export interface ClineAskQuestion {
	question: string
	options: string[]
	selected?: string
}

/** Payload of `ask: "plan_mode_respond"` / `"act_mode_respond"`. */
export interface ClinePlanModeResponse {
	response: string
	options: string[]
	selected?: string
}

function stringOptions(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return []
	}
	return value.filter((option): option is string => typeof option === "string" && option.trim().length > 0)
}

/**
 * Decodes a question ask. The host stores `{ question, options, selected }` as
 * JSON in `text`; legacy rows carry the question itself as plain text, so the
 * raw string is the fallback.
 */
export function parseAskQuestion(text: string | undefined): ClineAskQuestion {
	const trimmed = text?.trim() ?? ""
	const parsed = parseJson<{ question?: unknown; options?: unknown; selected?: unknown }>(trimmed)
	if (parsed && typeof parsed.question === "string") {
		return {
			question: parsed.question,
			options: stringOptions(parsed.options),
			selected: typeof parsed.selected === "string" ? parsed.selected : undefined,
		}
	}
	return { question: trimmed, options: [] }
}

/** Decodes a plan/act mode reply, which uses the same envelope with `response` instead of `question`. */
export function parsePlanModeResponse(text: string | undefined): ClinePlanModeResponse {
	const trimmed = text?.trim() ?? ""
	const parsed = parseJson<{ response?: unknown; options?: unknown; selected?: unknown }>(trimmed)
	if (parsed && typeof parsed.response === "string") {
		return {
			response: parsed.response,
			options: stringOptions(parsed.options),
			selected: typeof parsed.selected === "string" ? parsed.selected : undefined,
		}
	}
	return { response: trimmed, options: [] }
}

export type AskActionKind = "yesno" | "text" | "resume"

export interface AskActionPlan {
	kind: AskActionKind
	yesLabel?: string
	noLabel?: string
}

const TEXT_ASKS = new Set(["followup", "plan_mode_respond", "act_mode_respond", "completion_result", "command_output"])
const RESUME_ASKS = new Set(["resume_task", "resume_completed_task"])

const BUTTON_LABELS: Record<string, { yesLabel: string; noLabel: string }> = {
	command: { yesLabel: "Run command", noLabel: "Reject" },
	tool: { yesLabel: "Approve", noLabel: "Reject" },
	api_req_failed: { yesLabel: "Retry", noLabel: "Cancel" },
	browser_action_launch: { yesLabel: "Allow", noLabel: "Deny" },
	use_mcp_server: { yesLabel: "Approve", noLabel: "Reject" },
	mistake_limit_reached: { yesLabel: "Proceed", noLabel: "Cancel" },
	condense: { yesLabel: "Yes", noLabel: "No" },
	summarize_task: { yesLabel: "Yes", noLabel: "No" },
	new_task: { yesLabel: "Start new task", noLabel: "No" },
}

/** Decides which controls an ask row shows. */
export function planForAsk(ask: string | undefined): AskActionPlan {
	if (ask && RESUME_ASKS.has(ask)) {
		return { kind: "resume", yesLabel: "Resume" }
	}
	if (!ask || TEXT_ASKS.has(ask)) {
		return { kind: "text" }
	}
	return { kind: "yesno", ...(BUTTON_LABELS[ask] ?? { yesLabel: "Yes", noLabel: "No" }) }
}
