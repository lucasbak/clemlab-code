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

const DESCRIPTION_MAX_CHARS = 64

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
	return label.length > DESCRIPTION_MAX_CHARS ? `${label.slice(0, DESCRIPTION_MAX_CHARS - 1)}…` : label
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
 * A short, readable fallback label for a shell command when the model sent no
 * `description` and nothing was said or thought before it (older transcripts,
 * other models). The raw line is mostly noise — an absolute `cd`, a timeout, a
 * flag wall, the `| tail -6` that only trims output — so the label names the
 * action in words: the first stage of each command in the chain, as a verb
 * phrase (`ls -l /repo/logs` → `List /repo/logs`, `git commit` → `Commit`,
 * `bunx vitest run` → `Run the tests`), one label when the chain is a single
 * action (`cd repo && bun test` → `Run the tests`), and a count when a batch
 * runs several (`git push origin main +2 more`). A bare program name is not a
 * summary, so when flags arrive before any operand the first real argument is
 * kept: `head -5 app.log` → `Read app.log`. The full command stays one click
 * away. Never used over the model's own sentence (`commandDescription`) or over
 * what the assistant said before the call (`narrationMap`).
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
