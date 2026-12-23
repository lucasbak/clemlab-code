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
