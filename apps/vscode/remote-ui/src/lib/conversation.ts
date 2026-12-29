/** Pure helpers that turn the extension's state into what the remote UI renders. */

export interface ClineMessage {
	ts: number
	type: "ask" | "say"
	ask?: string
	say?: string
	text?: string
	reasoning?: string
	partial?: boolean
	images?: string[]
	files?: string[]
	/** Convergent-replica freshness stamp; higher means a newer copy of the same `ts`. */
	seq?: number
	/** Conversation fence the message belongs to. */
	epoch?: number
	/**
	 * Wall-clock ms when the row first appeared. `ts` is a message IDENTITY (a
	 * host-boot-seeded counter), not a time, so every "5 minutes ago" / "8:53 AM"
	 * label reads this. Absent on rows rehydrated from history, which carry no
	 * per-message time — the UI then shows none rather than a made-up one.
	 */
	createdAt?: number
	/**
	 * The model's own one-sentence summary of a shell command (what it does and
	 * why), shown instead of the raw command line when present.
	 */
	commandDescription?: string
}

export interface HistoryItem {
	id: string
	task: string
	ts: number
	totalCost?: number
	isFavorited?: boolean
	/** Working directory the task was started in (used to group the task list). */
	cwdOnTaskInitialization?: string
	modelId?: string
}

/** Last path segment of a working directory, for the project label. */
export function projectName(cwd: string | undefined): string {
	if (!cwd) {
		return ""
	}
	const trimmed = cwd.replace(/[\\/]+$/, "")
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
	return index === -1 ? trimmed : trimmed.slice(index + 1)
}

export interface ApiConfigurationLike {
	apiProvider?: string
	[key: string]: unknown
}

export interface AutoApprovalActionsLike {
	readFiles?: boolean
	editFiles?: boolean
	executeSafeCommands?: boolean
	useBrowser?: boolean
	useMcp?: boolean
}

/**
 * Authoritative UI mode for the current turn, owned by the extension
 * (`TurnState` in src/shared/ExtensionMessage.ts). Present on SDK hosts; absent
 * on classic/legacy ones, where the message-tail heuristics below are used.
 */
export type TurnPhase = "idle" | "streaming" | "awaiting_approval" | "awaiting_followup" | "completed" | "error" | "resumable"

export interface TurnStateLike {
	phase: TurnPhase
	anchorTs?: number
	seq: number
}

export interface ExtensionState {
	mode?: "plan" | "act"
	clineMessages?: ClineMessage[]
	/** True when the transcript was omitted from the snapshot (fetch it with getTaskMessages). */
	messagesOmitted?: boolean
	/** Number of messages in the current task's transcript when omitted. */
	messageCount?: number
	/** Conversation fence the transcript belongs to. */
	epoch?: number
	turnState?: TurnStateLike
	currentTaskItem?: HistoryItem
	taskHistory?: HistoryItem[]
	queuedPrompts?: QueuedPrompt[]
	backgroundCommandRunning?: boolean
	foregroundCommandRunning?: boolean
	apiConfiguration?: ApiConfigurationLike
	autoApprovalSettings?: { actions?: AutoApprovalActionsLike }
	/** Live subagent runs published by the extension. */
	subagentRuns?: SubagentRunSummary[]
	/** Open task tabs: the focused session plus every background session still live. */
	openTasks?: OpenTaskTab[]
}

/**
 * One open tab in the task view (`ExtensionState.openTasks`).
 *
 * `status` drives the tab's indicator: `running` while the session streams a
 * turn, `needs-input` while a tool approval or ask_question waits for the user,
 * `idle` when it is open with nothing in flight.
 */
export interface OpenTaskTab {
	/** Session/task id the tab is addressed by. */
	id: string
	/** The first user prompt of the tab's transcript, for the tab label. */
	title: string
	status: "running" | "needs-input" | "idle"
	/** True for the tab whose session the task view is showing. */
	focused: boolean
	/**
	 * The host-side remote-control switch for this conversation. Always true on
	 * a frame that reached a paired device: the bridge drops tabs that are not
	 * shared (see src/remote/state-frame.ts).
	 */
	remote?: boolean
}

/** A follow-up prompt the SDK is holding for the active session (`ExtensionState.queuedPrompts`). */
export interface QueuedPrompt {
	id: string
	prompt: string
	/** `queue` runs after the current turn; `steer` is injected mid-turn. */
	delivery: "queue" | "steer"
	attachmentCount: number
}

/** A subagent run as published in `ExtensionState.subagentRuns`. */
export interface SubagentRunSummary {
	id: string
	toolCallId?: string
	toolName: string
	name: string
	modelId?: string
	prompt: string
	status: "pending" | "running" | "completed" | "failed" | "cancelled"
	startedAt: number
	endedAt?: number
	iterations?: number
	toolCalls?: number
	inputTokens?: number
	outputTokens?: number
	cost?: number
	latestToolCall?: string
	resultPreview?: string
	error?: string
}

/** Full subagent run returned by `StateService.getSubagentRun` (drill-down). */
export interface SubagentRunDetail extends SubagentRunSummary {
	blocks?: Array<{ kind: "text" | "reasoning" | "stage"; text: string }>
	toolCallDetails?: Array<{
		id: string
		name: string
		inputSummary?: string
		outputSummary?: string
		error?: string
		durationMs?: number
	}>
	result?: string
}

/**
 * Merges the transcript with streaming partial messages, PRESERVING the
 * transcript's order.
 *
 * The host's transcript array is the conversation order: a row is appended when
 * it is created and updated in place afterwards, and `getTaskMessages` returns
 * it in that order. Sorting by `ts` is the wrong model: `ts` is a message
 * IDENTITY minted from a counter, and the moment any host code path mints one
 * from the wall clock (or re-hydrates a transcript with fresh ids) the numbers
 * stop ordering the conversation — a user prompt sorts past every reply. So the
 * base order is kept verbatim; a partial replaces the row with the same `ts`
 * when it is fresher, and a partial the transcript has not delivered yet goes
 * to the tail — but only when it really is newer than everything held.
 *
 * That last condition is the `seq` fence: the replica holds a WINDOW of the
 * newest rows (see TaskPanel's TRANSCRIPT_WINDOW_ROWS), while the partial stream
 * keeps pushing every row of the conversation. A partial for a row outside the
 * window (history the user has not paged in, or a copy from an epoch the host
 * has already replaced) must never be appended: it would print an old message
 * after the newest answer. `seq` is the host's monotonic stamp, so a row that is
 * being streamed right now always outranks the last row the transcript holds.
 */
export function mergeMessages(base: ClineMessage[], partials: Record<number, ClineMessage>): ClineMessage[] {
	const rows = base.slice()
	const indexByTs = new Map<number, number>()
	let newestSeq = 0
	for (let index = 0; index < rows.length; index++) {
		indexByTs.set(rows[index].ts, index)
		newestSeq = Math.max(newestSeq, rows[index].seq ?? 0)
	}
	const unseen: ClineMessage[] = []
	for (const partial of Object.values(partials)) {
		const index = indexByTs.get(partial.ts)
		if (index === undefined) {
			// Streamed row the transcript has not delivered yet — unless it is older
			// than what the transcript already holds (unstamped legacy rows have no
			// seq to compare, so they keep the old append-at-tail behaviour).
			if (newestSeq > 0 && (partial.seq ?? 0) <= newestSeq) {
				continue
			}
			unseen.push(partial)
			continue
		}
		// A finalized row wins; between two partial copies the newer seq wins, so a
		// late/replayed partial frame can never roll the text backwards.
		const existing = rows[index]
		if (existing.partial && (partial.seq ?? 0) >= (existing.seq ?? 0)) {
			rows[index] = partial
		}
	}
	if (unseen.length === 0) {
		return rows
	}
	// Unseen partials are all rows of the turn in flight: order them by freshness.
	unseen.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.ts - b.ts)
	return [...rows, ...unseen]
}

/**
 * Drops the partials that `mergeMessages` would ignore anyway: rows the
 * transcript already carries finalized at the same or a newer seq, and streamed
 * rows older than the newest stamped row the transcript holds.
 *
 * The host keeps a single partial in flight, but the client accumulates every
 * partial it was ever sent. Without this the map grew for the whole session —
 * every intermediate copy of every streamed answer stayed in memory, and each
 * chunk re-walked all of them.
 *
 * Returns the same object when nothing was dropped so callers can skip a
 * re-render.
 */
export function prunePartials(base: ClineMessage[], partials: Record<number, ClineMessage>): Record<number, ClineMessage> {
	const keys = Object.keys(partials)
	if (keys.length === 0) {
		return partials
	}
	const finalizedSeqByTs = new Map<number, number>()
	let newestSeq = 0
	for (const row of base) {
		newestSeq = Math.max(newestSeq, row.seq ?? 0)
		if (!row.partial) {
			finalizedSeqByTs.set(row.ts, row.seq ?? 0)
		}
	}
	let changed = false
	const kept: Record<number, ClineMessage> = {}
	for (const key of keys) {
		const partial = partials[Number(key)]
		if (!partial) {
			changed = true
			continue
		}
		const seq = partial.seq ?? 0
		const finalizedSeq = finalizedSeqByTs.get(partial.ts)
		if (finalizedSeq !== undefined) {
			if (seq <= finalizedSeq) {
				changed = true
				continue
			}
		} else if (newestSeq > 0 && seq <= newestSeq) {
			changed = true
			continue
		}
		kept[Number(key)] = partial
	}
	return changed ? kept : partials
}

/** Highest replica `seq` stamp in the transcript (0 when nothing is stamped). */
export function maxMessageSeq(messages: ClineMessage[]): number {
	let max = 0
	for (const message of messages) {
		const seq = message.seq ?? 0
		if (seq > max) {
			max = seq
		}
	}
	return max
}

/**
 * Merges transcript messages fetched from the host (getTaskMessages) into the
 * local transcript by `ts`, keeping the fresher copy of each message and the
 * order the host returned them in.
 *
 * Rows already held are updated in place; rows the host has that we do not are
 * appended in fetch order, which is the order the host appended them — so the
 * replica converges on the host's transcript order without ever re-sorting it.
 *
 * A fetched row that belongs to a different `epoch` than the one we hold is a
 * different conversation (a restarted host, a new task): the fetched copy wins
 * even when its seq is lower, because the counters restarted with it.
 */
export function mergeFetchedMessages(current: ClineMessage[], fetched: ClineMessage[]): ClineMessage[] {
	if (fetched.length === 0) {
		return current
	}
	const rows = current.slice()
	const indexByTs = new Map<number, number>()
	for (let index = 0; index < rows.length; index++) {
		indexByTs.set(rows[index].ts, index)
	}
	for (const message of fetched) {
		const index = indexByTs.get(message.ts)
		if (index === undefined) {
			indexByTs.set(message.ts, rows.length)
			rows.push(message)
			continue
		}
		const existing = rows[index]
		const sameEpoch = (existing.epoch ?? 0) === (message.epoch ?? 0)
		if (!sameEpoch || (message.seq ?? 0) >= (existing.seq ?? 0)) {
			rows[index] = message
		}
	}
	return rows
}

/**
 * Prepends a page of older transcript rows fetched by scrolling up (getTaskMessages
 * with `offset`). The page is contiguous and older than everything held, so rows we
 * already have are skipped (a retried or overlapping page) and the rest go in front
 * in fetch order — the order the host stored them in.
 */
export function prependOlderMessages(current: ClineMessage[], older: ClineMessage[]): ClineMessage[] {
	if (older.length === 0) {
		return current
	}
	const held = new Set(current.map((message) => message.ts))
	const fresh = older.filter((message) => !held.has(message.ts))
	if (fresh.length === 0) {
		return current
	}
	return [...fresh, ...current]
}

/**
 * The ask the extension is currently blocked on, if any. Prefers the ask the
 * host's `turnState` points at (`anchorTs`), then falls back to a non-partial
 * ask at the tail of the transcript.
 */
export function findPendingAsk(messages: ClineMessage[], turnState?: TurnStateLike): ClineMessage | undefined {
	if (
		turnState &&
		(turnState.phase === "awaiting_approval" || turnState.phase === "awaiting_followup" || turnState.phase === "error")
	) {
		const anchored =
			turnState.anchorTs !== undefined ? messages.find((message) => message.ts === turnState.anchorTs) : undefined
		if (anchored && anchored.type === "ask" && anchored.ask) {
			return anchored
		}
	}
	const last = messages[messages.length - 1]
	if (last && last.type === "ask" && !last.partial && last.ask) {
		return last
	}
	return undefined
}

export type AskActionKind = "text" | "yesno" | "resume"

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

/** Decides which controls the composer shows for the pending ask. */
export function planForAsk(ask: string | undefined): AskActionPlan {
	if (ask && RESUME_ASKS.has(ask)) {
		return { kind: "resume", yesLabel: "Resume" }
	}
	if (!ask || TEXT_ASKS.has(ask)) {
		return { kind: "text" }
	}
	return { kind: "yesno", ...(BUTTON_LABELS[ask] ?? { yesLabel: "Yes", noLabel: "No" }) }
}

// ---------------------------------------------------------------------------
// Payload parsers (the transcript stores JSON in `text` for most rows)
// ---------------------------------------------------------------------------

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

/** `say:"command"` uses this marker to separate the command from its output. */
export const COMMAND_OUTPUT_MARKER = "\nOutput:"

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
 * raw string is the fallback. Rendering the raw JSON (what used to happen) put
 * an unreadable blob in the transcript instead of the question and its buttons.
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

/**
 * Leading plumbing that says nothing about what a command does. `cd` is not
 * here: it is a program in its own right (`PLUMBING_PROGRAMS`) whose argument
 * is a directory, so it must never be read as `cd <program>`.
 */
const COMMAND_WRAPPERS = new Set(["timeout", "env", "nohup", "sudo", "command", "nice", "time"])

/**
 * Programs whose own segment names no action: `cd /repo && bun test` is one
 * action (`bun test`), and the first stage of `env | grep …` is the grep.
 */
const PLUMBING_PROGRAMS = new Set([
	"cd",
	"pushd",
	"popd",
	"export",
	"set",
	"unset",
	"source",
	".",
	"true",
	"false",
	"sleep",
	"wait",
	"env",
	"umask",
	"shopt",
	"alias",
])

const COMMAND_DESCRIPTION_MAX_CHARS = 64

/** `FOO=bar` — not a quoted sed script that happens to contain `=`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Redirections (`2>&1`, `>/dev/null`) are plumbing, not operands. */
const REDIRECTION = /^\d*[<>]/

function baseName(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

/** Quotes around an argument say nothing about the action. */
function stripQuotes(token: string): string {
	return token.replace(/^['"`]+|['"`]+$/g, "")
}

/** Splits a stage into words, keeping a quoted argument (`-c "a | b"`) whole. */
function splitWords(stage: string): string[] {
	const words: string[] = []
	let current = ""
	let quote: string | undefined
	for (const char of stage) {
		if (quote) {
			current += char
			if (char === quote) {
				quote = undefined
			}
			continue
		}
		if (char === "'" || char === '"' || char === "`") {
			quote = char
			current += char
			continue
		}
		if (/\s/.test(char)) {
			if (current) {
				words.push(current)
				current = ""
			}
			continue
		}
		current += char
	}
	if (current) {
		words.push(current)
	}
	return words
}

function capLabel(label: string): string {
	return label.length > COMMAND_DESCRIPTION_MAX_CHARS ? `${label.slice(0, COMMAND_DESCRIPTION_MAX_CHARS - 1)}…` : label
}

/**
 * Splits a command line into commands (`&&`, `||`, `;`, newline) and each
 * command into pipeline stages (`|`), ignoring separators inside quotes:
 * `sed 's/a|b/c/'` and `python3 -c "x | y"` are one stage, not three.
 */
function splitCommandLine(line: string): string[][] {
	const commands: string[][] = []
	let stages: string[] = []
	let current = ""
	let quote: string | undefined
	const pushStage = (): void => {
		const stage = current.trim()
		if (stage) {
			stages.push(stage)
		}
		current = ""
	}
	const pushCommand = (): void => {
		pushStage()
		if (stages.length > 0) {
			commands.push(stages)
		}
		stages = []
	}
	for (let index = 0; index < line.length; index++) {
		const char = line[index]
		if (quote) {
			current += char
			if (char === quote) {
				quote = undefined
			}
			continue
		}
		if (char === "'" || char === '"' || char === "`") {
			quote = char
			current += char
			continue
		}
		const pair = line.slice(index, index + 2)
		if (pair === "&&" || pair === "||") {
			pushCommand()
			index++
			continue
		}
		if (char === ";" || char === "\n") {
			pushCommand()
			continue
		}
		if (char === "|") {
			pushStage()
			continue
		}
		current += char
	}
	pushCommand()
	return commands
}

/**
 * What a program does, in the user's words: the row reads "List /repo/logs"
 * instead of `ls -l /repo/logs`. A program that is not here keeps its own name
 * — that is the most a command line can say about it.
 */
const PROGRAM_VERBS: Record<string, string> = {
	ls: "List",
	tree: "List",
	du: "Measure",
	df: "Check disk space",
	cat: "Read",
	head: "Read",
	tail: "Read",
	bat: "Read",
	less: "Read",
	more: "Read",
	sed: "Read",
	awk: "Read",
	cut: "Read",
	wc: "Count lines in",
	sort: "Sort",
	uniq: "Dedupe",
	grep: "Search for",
	egrep: "Search for",
	fgrep: "Search for",
	rg: "Search for",
	ag: "Search for",
	ack: "Search for",
	find: "Find",
	pwd: "Print the working directory",
	echo: "Print",
	printf: "Print",
	mkdir: "Create",
	touch: "Create",
	rm: "Delete",
	rmdir: "Delete",
	cp: "Copy",
	mv: "Move",
	ln: "Link",
	chmod: "Change permissions on",
	chown: "Change owner of",
	curl: "Fetch",
	wget: "Fetch",
	unzip: "Unpack",
	tar: "Unpack",
	zip: "Compress",
	gzip: "Compress",
	ps: "List processes",
	kill: "Stop",
	pkill: "Stop",
	diff: "Compare",
	cmp: "Compare",
	rsync: "Sync",
	ssh: "Connect to",
	jq: "Read the JSON from",
}

/** `git status` reads as "Check git status": the subcommand is the action. */
const GIT_VERBS: Record<string, string> = {
	status: "Check git status",
	diff: "Show the git diff",
	log: "Show the git log",
	show: "Show a commit",
	add: "Stage changes",
	commit: "Commit",
	push: "Push",
	pull: "Pull",
	fetch: "Fetch from the remote",
	checkout: "Switch branch",
	switch: "Switch branch",
	branch: "List branches",
	stash: "Stash",
	reset: "Reset",
	restore: "Restore files",
	rm: "Untrack",
	"ls-files": "List tracked files",
	"rev-parse": "Read a git ref",
	remote: "List remotes",
	tag: "Tag a release",
	blame: "Blame",
	config: "Read git config",
	clone: "Clone the repo",
}

/**
 * Programs that run something else: the word after the runner says what is
 * being run, so `bunx vitest run` is the test run and not `vitest run`.
 */
const RUNNERS = new Set([
	"bun",
	"bunx",
	"npx",
	"npm",
	"pnpm",
	"yarn",
	"deno",
	"node",
	"tsx",
	"ts-node",
	"python",
	"python3",
	"vitest",
	"jest",
	"mocha",
	"tsc",
	"biome",
	"eslint",
	"prettier",
	"vsce",
])

/** The verb for what a runner was asked to run. */
const RUNNER_VERBS: Record<string, string> = {
	test: "Run the tests",
	tests: "Run the tests",
	vitest: "Run the tests",
	jest: "Run the tests",
	mocha: "Run the tests",
	tsc: "Type-check",
	typecheck: "Type-check",
	lint: "Lint",
	eslint: "Lint",
	biome: "Lint",
	format: "Format",
	prettier: "Format",
	build: "Build",
	package: "Package",
	publish: "Publish",
	install: "Install dependencies",
	i: "Install dependencies",
	ci: "Install dependencies",
	add: "Install dependencies",
	start: "Start",
	dev: "Start",
	serve: "Serve",
}

/** The runner's own words: `bun run build` runs `build`. */
const RUNNER_PLUMBING = new Set(["run", "exec", "x", "--yes"])

/** Words the verb already covers (`bunx vitest run`, `biome check`). */
const RUNNER_MODES = new Set(["run", "exec", "check", "lint", "format", "write", "test"])

/** A script runner whose operand is a file (`python3 /tmp/x.py`) or inline code. */
const SCRIPT_LABELS: Record<string, string> = {
	python: "Run a python script",
	python3: "Run a python script",
	node: "Run a node script",
	tsx: "Run a tsx script",
	"ts-node": "Run a ts-node script",
	deno: "Run a deno script",
}

/** An operand that names a file (`src/foo.ts`, `/tmp/x.py`), not a bare word. */
const PATH_LIKE = /[\\/]|\.[a-z0-9]+$/i

/** A `chmod` mode (`+x`, `u+w`, `go-r`): a flag that does not start with `-`. */
const MODE_SPEC = /^[ugoa]*[+-][rwxXst]+$/

/** Programs whose two operands are "what to find" and "where to look". */
const SEARCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"])

interface CommandStage {
	/** The program the stage runs, without its directory (`/usr/bin/sed` → `sed`). */
	program: string
	/** The verb phrase the row reads as ("List /repo/logs"), capped for the head. */
	label: string
}

/** What a stage reads as: "List /repo/logs", "Run the tests in src/remote". */
function labelStage(program: string, operands: string[]): string {
	if (program === "git") {
		const [subcommand, ...rest] = operands
		const verb = subcommand ? GIT_VERBS[subcommand] : undefined
		if (verb) {
			return rest.length > 0 ? `${verb} ${rest.join(" ")}` : verb
		}
		return operands.length > 0 ? `git ${operands.join(" ")}` : "git"
	}
	if ((program === "sed" || program === "awk") && /^s[/|#]/.test(operands[0] ?? "")) {
		// `sed 's/a/b/'` rewrites text; `sed -n '1,12p' file` reads it.
		const rest = operands.slice(1)
		return rest.length > 0 ? `Rewrite ${rest.join(" ")}` : "Rewrite"
	}
	if (SEARCH_PROGRAMS.has(program) && operands.length >= 2) {
		// `grep -rn foo src` searches for `foo` in `src`.
		return `Search for ${operands[0]} in ${operands.slice(1).join(" ")}`
	}
	if (RUNNERS.has(program)) {
		return runnerLabel(program, operands)
	}
	const verb = PROGRAM_VERBS[program] ?? program
	return operands.length > 0 ? `${verb} ${operands.join(" ")}` : verb
}

/**
 * `bunx vitest run src/foo.test.ts` → "Run the tests in src/foo.test.ts": the
 * runner's own plumbing is dropped, the word that names the work picks the
 * verb, and the words that verb does not cover stay on as its target.
 */
function runnerLabel(program: string, operands: string[]): string {
	const words = [...operands]
	while (words.length > 0 && RUNNER_PLUMBING.has(words[0])) {
		words.shift()
	}
	const target = words[0]
	const verb = (target ? RUNNER_VERBS[target] : undefined) ?? RUNNER_VERBS[program]
	if (!verb) {
		if (target && PATH_LIKE.test(target)) {
			return `Run ${words.join(" ")}`
		}
		return SCRIPT_LABELS[program] ?? `Run ${words.join(" ")}`
	}
	// `biome check` lints and `biome format` formats: the mode word decides.
	const mode = words.some((word) => word === "format" || word === "write") ? "Format" : undefined
	const phrase = mode && (verb === "Lint" || verb === "Format") ? mode : verb
	const tail = (target && RUNNER_VERBS[target] ? words.slice(1) : words).filter((word) => !RUNNER_MODES.has(word))
	if (tail.length === 0) {
		return phrase
	}
	return tail.every((word) => PATH_LIKE.test(word)) ? `${phrase} in ${tail.join(" ")}` : `${phrase} ${tail.join(" ")}`
}

/** Reads one pipeline stage into a program and its first meaningful operands. */
function readStage(stage: string): CommandStage | undefined {
	const operands: string[] = []
	let program = ""
	for (const token of splitWords(stage)) {
		if (!program) {
			// Leading plumbing: `FOO=bar`, `timeout 120`, `env -i`, `sudo -u`.
			if (ASSIGNMENT.test(token) || COMMAND_WRAPPERS.has(token) || token.startsWith("-") || /^\d+[smhd]?$/.test(token)) {
				continue
			}
			program = baseName(token.replace(/^[({]+/, ""))
			continue
		}
		if (token.startsWith("-") || REDIRECTION.test(token) || ASSIGNMENT.test(token)) {
			// A flag wall says nothing about the action. Once the label already
			// names an action (`git commit`) it is the end of the story; while it
			// is still just a program name (`head`) keep scanning past the flags
			// for the operand that makes the row meaningful.
			if (operands.length >= 1) {
				break
			}
			continue
		}
		const argument = stripQuotes(token)
		// Flag values (`-n 20`, `-n '1,12p'`) are operands of the flag, not the
		// action the command performs, and a `chmod` mode (`+x`, `u+w`) is a
		// flag in everything but its first character.
		if (!argument || /^[\d.,]+[a-z]?$/i.test(argument) || MODE_SPEC.test(argument)) {
			continue
		}
		operands.push(argument)
		if (operands.length >= 3) {
			break
		}
	}
	if (!program) {
		return undefined
	}
	return { program, label: capLabel(labelStage(program, operands)) }
}

/** The action a pipeline performs: its first stage that is not plumbing. */
function readCommand(stages: string[]): CommandStage | undefined {
	for (const stage of stages) {
		const read = readStage(stage)
		if (read && !PLUMBING_PROGRAMS.has(read.program)) {
			return read
		}
	}
	return stages.map(readStage).find(Boolean)
}

/**
 * Mirrors the sidebar's describeCommand (webview-ui chat-view rows): a short,
 * readable fallback label for a shell command when the model sent no
 * `description` and nothing was said or thought before it. The raw line is
 * mostly noise — an absolute `cd`, a timeout, a flag wall, the `| tail -6` that
 * only trims output — so the label names the action in words: the first stage
 * of each command in the chain, as a verb phrase (`ls -l /repo/logs` →
 * `List /repo/logs`, `git commit` → `Commit`, `bunx vitest run` → `Run the
 * tests`), one label when the chain is a single action (`cd repo && bun test`
 * → `Run the tests`), and a count when a batch runs several
 * (`git push origin main +2 more`). A bare program name is not a summary, so
 * when flags arrive before any operand the first real argument is kept:
 * `head -5 app.log` → `Read app.log`.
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
	const actions = splitCommandLine(firstLine)
		.map(readCommand)
		.filter((action): action is CommandStage => action !== undefined && !PLUMBING_PROGRAMS.has(action.program))
		.map((action) => action.label)
	if (actions.length === 0) {
		// Nothing but plumbing (`cd /repo`): show the line as written.
		return capLabel(firstLine)
	}
	return actions.length === 1 ? actions[0] : `${actions[0]} +${actions.length - 1} more`
}

/** A narration label is a row label, not prose, but a sentence reads better than a truncated clause. */
const NARRATION_MAX_CHARS = 96

/** Shorter than this and a sentence says nothing on its own ("OK", "Let me check"). */
const NARRATION_MIN_CHARS = 16

function cleanNarrationParagraph(paragraph: string): string {
	return paragraph
		.replace(/\s+/g, " ")
		.replace(/^(?:[#>*\-+]|\d+[.)])\s+/, "")
		.replace(/[`*_]+/g, "")
		.trim()
}

function capNarration(sentence: string): string {
	// A row label does not end in a full stop; "?" and "!" still read as written.
	const label = sentence.replace(/\.+$/, "")
	return label.length > NARRATION_MAX_CHARS ? `${label.slice(0, NARRATION_MAX_CHARS - 1)}…` : label
}

/**
 * One-line summary of what the assistant said or thought before an action: the
 * last sentence of the last paragraph, with fenced code, list markers and
 * emphasis stripped. The command-derived label (`describeCommand`) names the
 * program; the model's own narration says what it is doing — "Let me check
 * which bundle shipped" reads better than `head /tmp/vsix.log`.
 */
export function summarizeNarration(text: string | undefined): string {
	const body = (text ?? "").replace(/```[\s\S]*?```/g, " ")
	const paragraphs = body
		.split(/\n\s*\n/)
		.map(cleanNarrationParagraph)
		.filter(Boolean)
	// Thinking blocks end with the intent, so read from the end; a terse tail
	// ("OK.", "Let me check") is skipped for the sentence before it.
	let terse = ""
	for (const paragraph of [...paragraphs].reverse()) {
		const sentences = paragraph
			.split(/(?<=[.!?])\s+/)
			.map((sentence) => sentence.trim())
			.filter(Boolean)
		for (const sentence of [...sentences].reverse()) {
			terse ||= sentence
			if (sentence.length >= NARRATION_MIN_CHARS) {
				return capNarration(sentence)
			}
		}
	}
	return terse ? capNarration(terse) : ""
}

/** Rows that carry no narrative: they neither supply nor reset the narration. */
const NARRATION_TRANSPARENT = new Set([
	"api_req_started",
	"api_req_finished",
	"command_output",
	"checkpoint_created",
	"deleted_api_reqs",
	"conditional_rules_applied",
	"hook_output_stream",
	"mcp_server_request_started",
	"mcp_server_response",
	"subagent_usage",
])

/**
 * The narration that introduced each command row: the nearest prose or thinking
 * block before it, within the same turn. A command consumes its narration, so a
 * run of commands does not all wear the same sentence; a tool row or a user
 * prompt ends the turn's narration.
 */
export function narrationMap(messages: ClineMessage[]): Map<number, string> {
	const out = new Map<number, string>()
	let narration: string | undefined
	for (const message of messages) {
		const kind = message.type === "say" ? message.say : undefined
		if (kind === "reasoning" || kind === "text" || kind === "completion_result") {
			// An empty streamed text block ("\n\n") must not erase the thinking
			// that introduced the action.
			narration = summarizeNarration(message.text) || narration
			continue
		}
		if (kind === "command") {
			if (narration) {
				out.set(message.ts, narration)
				narration = undefined
			}
			continue
		}
		if (kind && NARRATION_TRANSPARENT.has(kind)) {
			continue
		}
		narration = undefined
	}
	return out
}

// ---------------------------------------------------------------------------
// Diff parsing (ClineSayTool.diff uses SEARCH/REPLACE blocks)
// ---------------------------------------------------------------------------

export interface DiffLine {
	kind: "add" | "remove" | "context" | "hunk"
	text: string
}

const SEARCH_HEADER = "------- SEARCH"
const REPLACE_DIVIDER = "======="
const REPLACE_HEADER = "+++++++ REPLACE"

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
			// Unified-diff fallback (no SEARCH/REPLACE markers).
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

/** `say:"compaction"` payload. */
export interface ClineCompactionInfo {
	status?: string
	mode?: string
	tokensBefore?: number
	tokensAfter?: number
	messagesBefore?: number
	messagesAfter?: number
}

// ---------------------------------------------------------------------------
// Aggregate derivations used by the Environment / Outputs panels
// ---------------------------------------------------------------------------

const FILE_TOOLS = new Set(["editedExistingFile", "newFileCreated", "fileDeleted"])

export interface FileChange {
	path: string
	tool: string
	adds: number
	removes: number
}

/** Files created/edited/deleted in the transcript, most recent first. */
export function filesTouched(messages: ClineMessage[]): FileChange[] {
	const byPath = new Map<string, FileChange>()
	for (const message of messages) {
		if (message.say !== "tool" && message.ask !== "tool") {
			continue
		}
		const tool = parseSayTool(message)
		if (!tool || !tool.path || !FILE_TOOLS.has(tool.tool)) {
			continue
		}
		const stats = diffStats(parseDiff(tool.diff))
		const existing = byPath.get(tool.path)
		byPath.set(tool.path, {
			path: tool.path,
			tool: tool.tool,
			adds: (existing?.adds ?? 0) + stats.adds,
			removes: (existing?.removes ?? 0) + stats.removes,
		})
	}
	return [...byPath.values()].reverse()
}

export interface ApiReqTotals {
	calls: number
	tokensIn: number
	tokensOut: number
	cost: number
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
		// Every api_req_started row IS one model call, even before the host stamps
		// usage onto it — otherwise a finished call without cost data would sit in
		// the divider as "Waiting for model…" forever.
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

/** Compact count for tight chips: 950 → "950", 3200 → "3.2k", 1500000 → "1.5M". */
export function formatCompactCount(count: number): string {
	if (count >= 1_000_000) {
		return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
	}
	if (count >= 1_000) {
		return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`
	}
	return `${count}`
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

export function formatDuration(ms: number): string {
	if (ms < 1000) {
		return `${Math.max(0, Math.round(ms))}ms`
	}
	const totalSeconds = Math.round(ms / 1000)
	if (totalSeconds < 60) {
		return `${totalSeconds}s`
	}
	const minutes = Math.floor(totalSeconds / 60)
	const seconds = totalSeconds % 60
	if (minutes < 60) {
		return `${minutes}m ${String(seconds).padStart(2, "0")}s`
	}
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** Best-effort model label from the (redacted) api configuration. */
export function modelLabel(state: ExtensionState | null | undefined): string | undefined {
	const config = state?.apiConfiguration
	if (!config) {
		return undefined
	}
	for (const [key, value] of Object.entries(config)) {
		if (typeof value === "string" && value && /model(id|name)$/i.test(key)) {
			return value
		}
	}
	return undefined
}

export function providerLabel(state: ExtensionState | null | undefined): string | undefined {
	const provider = state?.apiConfiguration?.apiProvider
	return typeof provider === "string" && provider ? provider : undefined
}

// ---------------------------------------------------------------------------
// Agent map derivation (transcript fallback + live registry)
// ---------------------------------------------------------------------------

export interface AgentRunItem {
	index: number
	prompt: string
	status: SubagentStatus
	toolCalls: number
	inputTokens: number
	outputTokens: number
	totalCost: number
	contextTokens: number
	contextWindow: number
	latestToolCall?: string
	result?: string
	error?: string
}

export interface AgentRun {
	key: string
	startedAt: number
	updatedAt: number
	status: "running" | "completed" | "failed"
	items: AgentRunItem[]
}

/**
 * Rebuilds subagent batches from the transcript (`use_subagents` starts a batch,
 * `subagent` updates its items). Used when the extension does not publish
 * `subagentRuns` (older hosts) and as the remote UI's offline view.
 */
export function deriveAgentRuns(messages: ClineMessage[]): AgentRun[] {
	const runs: AgentRun[] = []
	let current: AgentRun | undefined
	for (const message of messages) {
		if (message.type !== "say") {
			continue
		}
		if (message.say === "use_subagents") {
			const prompts = parseSubagentPrompts(message.text)
			current = {
				key: `batch-${message.ts}`,
				startedAt: message.ts,
				updatedAt: message.ts,
				status: "running",
				items: prompts.map((prompt, index) => ({
					index: index + 1,
					prompt,
					status: "pending",
					toolCalls: 0,
					inputTokens: 0,
					outputTokens: 0,
					totalCost: 0,
					contextTokens: 0,
					contextWindow: 0,
				})),
			}
			runs.push(current)
			continue
		}
		if (message.say !== "subagent") {
			continue
		}
		const status = parseSubagentStatus(message)
		if (!status) {
			continue
		}
		if (!current) {
			current = {
				key: `batch-${message.ts}`,
				startedAt: message.ts,
				updatedAt: message.ts,
				status: "running",
				items: [],
			}
			runs.push(current)
		}
		current.updatedAt = Math.max(current.updatedAt, message.ts)
		current.status = status.status
		current.items = status.items.map((item) => ({
			index: item.index,
			prompt: item.prompt,
			status: item.status,
			toolCalls: item.toolCalls,
			inputTokens: item.inputTokens,
			outputTokens: item.outputTokens,
			totalCost: item.totalCost,
			contextTokens: item.contextTokens,
			contextWindow: item.contextWindow,
			latestToolCall: item.latestToolCall,
			result: item.result,
			error: item.error,
		}))
	}
	return runs
}

/** Flattens transcript-derived runs into the same summary shape as the live registry. */
export function agentRunsFromTranscript(messages: ClineMessage[]): SubagentRunSummary[] {
	const summaries: SubagentRunSummary[] = []
	for (const run of deriveAgentRuns(messages)) {
		for (const item of run.items) {
			summaries.push({
				id: `${run.key}-${item.index}`,
				toolName: "subagent",
				name: "subagent",
				prompt: item.prompt,
				status: item.status,
				startedAt: run.startedAt,
				endedAt: item.status === "completed" || item.status === "failed" ? run.updatedAt : undefined,
				toolCalls: item.toolCalls,
				inputTokens: item.inputTokens,
				outputTokens: item.outputTokens,
				cost: item.totalCost,
				latestToolCall: item.latestToolCall,
				resultPreview: item.result,
				error: item.error,
			})
		}
	}
	return summaries
}

/** Prefers the live registry summaries; falls back to the transcript when absent. */
export function agentRuns(state: ExtensionState | null | undefined, messages: ClineMessage[]): SubagentRunSummary[] {
	if (state?.subagentRuns && state.subagentRuns.length > 0) {
		return state.subagentRuns
	}
	return agentRunsFromTranscript(messages)
}

/** Enabled auto-approval action labels (empty means every action asks first). */
export function autoApprovalChips(state: ExtensionState | null | undefined): string[] {
	const actions = state?.autoApprovalSettings?.actions
	if (!actions) {
		return []
	}
	const chips: string[] = []
	if (actions.readFiles) {
		chips.push("read")
	}
	if (actions.editFiles) {
		chips.push("edit")
	}
	if (actions.executeSafeCommands) {
		chips.push("commands")
	}
	if (actions.useBrowser) {
		chips.push("browser")
	}
	if (actions.useMcp) {
		chips.push("MCP")
	}
	return chips
}

/** True when the transcript ends on a completion result. */
export function isTaskComplete(messages: ClineMessage[]): boolean {
	const last = messages[messages.length - 1]
	if (!last) {
		return false
	}
	const kind = last.type === "ask" ? last.ask : last.say
	return kind === "completion_result" || kind === "plan_completion_result"
}

/** True while the model is working (a task exists, nothing is waiting on us, not finished). */
export function isTaskRunning(messages: ClineMessage[], hasActiveTask: boolean): boolean {
	return hasActiveTask && !findPendingAsk(messages) && !isTaskComplete(messages)
}

/**
 * True while the agent is working on the turn, used to show the Stop button.
 * The host's authoritative `turnState` wins when present (SDK hosts): a finished
 * answer ends the turn with `phase: "completed"` / `"awaiting_followup"` /
 * `"idle"` even when the transcript tail is not a completion row, so Stop no
 * longer lingers after the reply. Classic/legacy hosts fall back to the tail
 * heuristic.
 */
export function isTurnRunning(
	state: ExtensionState | null | undefined,
	messages: ClineMessage[],
	hasActiveTask: boolean,
): boolean {
	const phase = state?.turnState?.phase
	if (phase) {
		return phase === "streaming"
	}
	return isTaskRunning(messages, hasActiveTask)
}

export function isAgentRunning(status: SubagentRunSummary["status"]): boolean {
	return status === "pending" || status === "running"
}

/**
 * "just now", "5 minutes ago", "1 hour ago", "3 days ago" — the transcript's
 * per-message timestamp, in the same voice as the desktop client. Takes the
 * row's WALL CLOCK (`ClineMessage.createdAt`), never its `ts` (which is an
 * identity minted by the host's counter, not a time). `now` is injectable so
 * tests do not depend on the clock.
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

/**
 * "45s", "4m 25s", "1h 02m" — the elapsed clock beside the running row's verb.
 * Mirrors the local webview's `formatElapsed` (rows/AgentStatusLine.tsx) so both
 * clients count the same way.
 */
export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000))
	if (totalSeconds < 60) {
		return `${totalSeconds}s`
	}
	const minutes = Math.floor(totalSeconds / 60)
	const seconds = totalSeconds % 60
	if (minutes < 60) {
		return `${minutes}m ${String(seconds).padStart(2, "0")}s`
	}
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`
}

/**
 * Wall-clock stamp under a user bubble ("8:53 AM"), like the desktop client.
 * Returns "" for a missing timestamp or an environment without Intl.
 */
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

/** The queued-prompt summary line: "Queued message", "2 steering messages", … */
export function queuedSummary(items: QueuedPrompt[]): string {
	const steer = items.filter((item) => item.delivery === "steer").length
	const queue = items.length - steer
	if (steer === 0) {
		return items.length === 1 ? "Queued message" : `${items.length} queued messages`
	}
	if (queue === 0) {
		return items.length === 1 ? "Steering message" : `${items.length} steering messages`
	}
	return `${queue} queued, ${steer} steering`
}

/** Attachment count as a short label, or undefined when there are none. */
export function attachmentCountLabel(count: number | undefined): string | undefined {
	if (!count || count <= 0) {
		return undefined
	}
	return count === 1 ? "1 attachment" : `${count} attachments`
}

/**
 * Whether the host has no conversation shared with remote devices.
 *
 * `openTasks` on a frame that reached a paired device only holds the shared
 * conversations (src/remote/state-frame.ts drops the rest), so an empty list
 * means nothing is shared. A host that predates the per-conversation switch
 * omits the field altogether, which is not the same as nothing shared.
 */
export function hasNothingShared(state: ExtensionState | null | undefined): boolean {
	return Array.isArray(state?.openTasks) && state.openTasks.length === 0
}

// ---------------------------------------------------------------------------
// Transcript completeness
// ---------------------------------------------------------------------------

/**
 * How long a shortfall has to persist before the banner tells the user about
 * it. A snapshot's message count and the page fetched for it are taken at
 * slightly different moments, so a gap that closes by itself must not flash a
 * warning at the top of the conversation.
 */
export const TRANSCRIPT_SETTLE_MS = 3000

/** Bookkeeping for the completeness guard (TaskPanel's sync loop). */
export interface TranscriptCompletenessState {
	/** `epoch:want:have` of the shortfall the full-refetch retry was spent on. */
	retriedKey: string
	/** `epoch:want:have` of the shortfall currently being timed. */
	gapKey: string
	/** When that shortfall was first seen (`Date.now()`). */
	since: number
}

export function emptyCompleteness(): TranscriptCompletenessState {
	return { retriedKey: "", gapKey: "", since: 0 }
}

export interface CompletenessDecision {
	/** Retry the sync with a full refetch before telling the user anything. */
	retry: boolean
	/** Banner to show, or null when nothing should be shown. */
	incomplete: { have: number; want: number } | null
}

/**
 * Decides what the completeness guard does after a sync.
 *
 * `have` is the index one past the last row held (window start + rows held) and
 * `want` is the host's message count, so the replica is whole when `have`
 * reaches `want`. Holding MORE rows than the host counts is not a shortfall: a
 * snapshot's count can lag the page that was just fetched, and reporting
 * "showing 21640 of 21639 messages" raised a banner that flickered at every
 * frame while nothing was missing. A real shortfall (`have < want`) is retried
 * once with a full refetch, then reported only if the same gap is still there
 * `TRANSCRIPT_SETTLE_MS` later.
 */
export function decideTranscriptCompleteness(
	state: TranscriptCompletenessState,
	input: { epoch: number; want: number; have: number; now: number },
): CompletenessDecision {
	const { epoch, want, have, now } = input
	if (want <= 0 || have >= want) {
		state.retriedKey = ""
		state.gapKey = ""
		state.since = 0
		return { retry: false, incomplete: null }
	}
	const key = `${epoch}:${want}:${have}`
	if (state.retriedKey !== key) {
		state.retriedKey = key
		state.gapKey = key
		state.since = now
		return { retry: true, incomplete: null }
	}
	if (state.gapKey !== key) {
		state.gapKey = key
		state.since = now
	}
	return { retry: false, incomplete: now - state.since >= TRANSCRIPT_SETTLE_MS ? { have, want } : null }
}

/**
 * Whether the frame carries a conversation this device may see and drive.
 *
 * The bridge forwards the focused conversation only while it is shared with
 * remote devices: `currentTaskItem` and the focused conversation's state are
 * dropped otherwise, and its transcript count is zeroed (see
 * src/remote/state-frame.ts). A frame that lists `openTasks` without a
 * `currentTaskItem` therefore means the focused conversation is not shared — or
 * the host has none — and there is nothing to fetch. A host that predates the
 * per-conversation switch omits `openTasks` and is taken at its word.
 */
export function hasSharedFocusedConversation(state: ExtensionState | null | undefined): boolean {
	if (!Array.isArray(state?.openTasks)) {
		return true
	}
	return state?.currentTaskItem !== undefined
}
