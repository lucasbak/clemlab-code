/**
 * Folds the transcript into the items the conversation column renders: prose
 * rows, one "N model calls · tokens · $" divider per model call, and collapsed
 * runs of actions ("Ran 5 commands ›", "Edited 2 files, ran 9 commands +215 ›").
 *
 * The action runs are what make a long transcript readable: a turn that reads
 * ten files, runs six commands and edits three of them is a few lines of prose
 * plus one summary row instead of twenty rows of terminal output. Expanding the
 * summary shows the individual rows, unchanged.
 */
import { type ApiReqTotals, aggregateApiReqs, type ClineMessage, parseApiReqInfo, parseSayTool } from "./conversation"

export interface ActionGroupSummary {
	commands: number
	files: number
	created: number
	reads: number
	adds: number
	removes: number
	/** Model calls that produced this run (the `api_req_started` rows it absorbed). */
	calls: number
	/** Tokens across those model calls. */
	tokens: number
	cost: number
	/** File name when the run created exactly one file (shown in the label). */
	createdName?: string
	/** Command line of the run's still-running command, if any. */
	liveCommand?: string
	running: boolean
	label: string
}

export type TranscriptItem =
	| { kind: "message"; key: string; message: ClineMessage }
	| { kind: "api"; key: string; totals: ApiReqTotals }
	| { kind: "group"; key: string; rows: ClineMessage[]; summary: ActionGroupSummary }

const FILE_TOOLS = new Set(["editedExistingFile", "newFileCreated", "fileDeleted"])
const READ_TOOLS = new Set(["readFile", "listFilesTopLevel", "listFilesRecursive", "listCodeDefinitionNames", "searchFiles"])

/** `say`/`ask` kinds that belong to an action run rather than to the prose. */
const ACTION_KINDS = new Set([
	"command",
	"command_output",
	"tool",
	"use_mcp_server",
	"browser_action",
	"browser_action_launch",
	"browser_action_result",
	"mcp_server_request_started",
	"mcp_server_response",
	"hook_status",
	"hook_output_stream",
])

function kindOf(message: ClineMessage): string | undefined {
	return message.type === "say" ? message.say : message.ask
}

function isActionRow(message: ClineMessage): boolean {
	const kind = kindOf(message)
	return kind !== undefined && ACTION_KINDS.has(kind)
}

function isPendingActionAsk(message: ClineMessage, pendingAskTs?: number): boolean {
	return message.ts === pendingAskTs && message.type === "ask" && (message.ask === "tool" || message.ask === "command")
}

function basename(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`
}

function diffStats(diff: string | undefined): { adds: number; removes: number } {
	if (!diff) {
		return { adds: 0, removes: 0 }
	}
	let adds = 0
	let removes = 0
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) {
			adds++
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			removes++
		}
	}
	return { adds, removes }
}

/** Summarizes an action run for its collapsed header row. */
export function summarizeActions(rows: ClineMessage[]): ActionGroupSummary {
	let commands = 0
	let reads = 0
	let other = 0
	let adds = 0
	let removes = 0
	const files = new Set<string>()
	const created: string[] = []
	let liveCommand: string | undefined
	let running = false

	for (const message of rows) {
		if (message.partial) {
			running = true
		}
		const kind = kindOf(message)
		if (kind === "command") {
			commands++
			if (message.partial) {
				// The model's own sentence wins; the raw command line is the fallback.
				liveCommand = message.commandDescription?.trim() || (message.text ?? "").split("\n")[0].replace(/^`|`$/g, "")
			}
			continue
		}
		if (kind === "command_output") {
			continue
		}
		if (kind === "tool") {
			const tool = parseSayTool(message)
			if (!tool) {
				other++
				continue
			}
			if (tool.tool === "newFileCreated" && tool.path) {
				created.push(tool.path)
			}
			if (tool.path && FILE_TOOLS.has(tool.tool)) {
				files.add(tool.path)
				const stats = diffStats(tool.diff)
				adds += stats.adds
				removes += stats.removes
			} else if (READ_TOOLS.has(tool.tool)) {
				reads++
			} else {
				other++
			}
			continue
		}
		other++
	}

	const createdName = created.length === 1 ? basename(created[0]) : undefined
	const parts: string[] = []
	if (files.size > 0) {
		parts.push(
			created.length > 0
				? `Created ${createdName ?? plural(created.length, "file")}`
				: `Edited ${plural(files.size, "file")}`,
		)
	}
	if (commands > 0) {
		parts.push(`ran ${plural(commands, "command")}`)
	}
	if (reads > 0) {
		parts.push(`read ${plural(reads, "file")}`)
	}
	if (other > 0) {
		parts.push(plural(other, "step"))
	}
	const label = parts.length > 0 ? parts.join(", ") : "Actions"

	return {
		commands,
		files: files.size,
		created: created.length,
		reads,
		adds,
		removes,
		calls: 0,
		tokens: 0,
		cost: 0,
		createdName,
		liveCommand,
		running,
		label,
	}
}

/**
 * Added/removed lines across every file edit in the transcript — the header's
 * "+3.2k −19" chip. Counts the same rows and diffs as the action groups.
 */
export function transcriptDiffTotals(messages: ClineMessage[]): { adds: number; removes: number } {
	let adds = 0
	let removes = 0
	for (const message of messages) {
		if (kindOf(message) !== "tool") {
			continue
		}
		const tool = parseSayTool(message)
		if (!tool || !tool.path || !FILE_TOOLS.has(tool.tool)) {
			continue
		}
		const stats = diffStats(tool.diff)
		adds += stats.adds
		removes += stats.removes
	}
	return { adds, removes }
}

/**
 * Groups the transcript. `pendingAskTs` keeps the ask the extension is blocked on
 * out of a collapsed run so its buttons are always visible.
 *
 * Model-call rows (`api_req_started` / `api_req_finished`) are absorbed by the
 * run they produced instead of becoming their own dividers: a divider that
 * lands between two commands of the same run reads as if the run happened twice
 * and pushes the transcript apart. When there is no run around them they still
 * render as a single divider.
 */
export function groupTranscript(messages: ClineMessage[], pendingAskTs?: number): TranscriptItem[] {
	const items: TranscriptItem[] = []
	let pendingApi: ClineMessage[] = []
	let pendingApiKey: string | null = null
	let run: ClineMessage[] = []
	let runApi: ClineMessage[] = []
	let previousWasCommand = false

	const flushApi = () => {
		if (pendingApi.length === 0) {
			return
		}
		items.push({
			kind: "api",
			key: pendingApiKey ?? `api-${pendingApi[0].ts}`,
			totals: aggregateApiReqs(pendingApi),
		})
		pendingApi = []
		pendingApiKey = null
	}
	const flushRun = () => {
		if (run.length === 0) {
			runApi = []
			return
		}
		const summary = summarizeActions(run)
		if (runApi.length > 0) {
			const totals = aggregateApiReqs(runApi)
			summary.calls = totals.calls
			summary.tokens = totals.tokensIn + totals.tokensOut
			summary.cost = totals.cost
		}
		// A run of one row is not worth a summary header — the row itself is the
		// summary ("Edit path +3" reads better than "Edited 1 file ›").
		if (run.length === 1) {
			items.push({ kind: "message", key: `m-${run[0].ts}`, message: run[0] })
		} else {
			items.push({ kind: "group", key: `g-${run[0].ts}`, rows: run, summary })
		}
		run = []
		runApi = []
	}

	for (const message of messages) {
		// Model-call rows fold into the run they belong to, or into one divider.
		if (message.type === "say" && (message.say === "api_req_started" || message.say === "api_req_finished")) {
			const info = parseApiReqInfo(message)
			if (info?.streamingFailedMessage || info?.cancelReason) {
				flushRun()
				flushApi()
				items.push({ kind: "message", key: `m-${message.ts}`, message })
				previousWasCommand = false
				continue
			}
			if (run.length > 0) {
				runApi.push(message)
				continue
			}
			if (pendingApiKey === null) {
				pendingApiKey = `api-${message.ts}`
			}
			pendingApi.push(message)
			continue
		}
		// The output row repeats what the combined command row already shows.
		if (message.type === "say" && message.say === "command_output" && previousWasCommand) {
			continue
		}
		if (isPendingActionAsk(message, pendingAskTs)) {
			flushRun()
			flushApi()
			items.push({ kind: "message", key: `m-${message.ts}`, message })
			previousWasCommand = false
			continue
		}
		if (isActionRow(message)) {
			// The model calls that preceded this action are the ones that produced it.
			if (pendingApi.length > 0) {
				runApi.push(...pendingApi)
				pendingApi = []
				pendingApiKey = null
			}
			run.push(message)
			previousWasCommand = message.type === "say" && message.say === "command"
			continue
		}
		flushRun()
		flushApi()
		items.push({ kind: "message", key: `m-${message.ts}`, message })
		previousWasCommand = false
	}
	flushRun()
	flushApi()
	return items
}
