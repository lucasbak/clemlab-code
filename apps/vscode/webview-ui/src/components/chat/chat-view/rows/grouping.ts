/**
 * Folds runs of actions into the summary rows of the paired remote UI's
 * transcript ("Ran 5 commands ›", "Edited 2 files, ran 9 commands +215 ›").
 *
 * Ported from `remote-ui/src/lib/grouping.ts`, adapted to the webview's
 * grouping pipeline: `groupMessages` has already turned browser sessions into
 * arrays, so this pass takes that list and returns the same shape with action
 * runs replaced by arrays tagged `_isActionGroup` (the way the old low-stakes
 * tool groups were tagged `_isToolGroup`).
 *
 * The runs are what make a long transcript readable: a turn that reads ten
 * files, runs six commands and edits three of them is a few lines of prose plus
 * one summary row instead of twenty rows of terminal output. Expanding the
 * summary shows the individual rows, unchanged.
 */
import type { ClineMessage } from "@shared/ExtensionMessage"
import { describeCommand, parseCommandText, parseDiff, diffStats as parseDiffStats, parseSayTool } from "./conversation"

export interface ActionGroupSummary {
	commands: number
	files: number
	created: number
	reads: number
	adds: number
	removes: number
	/** File name when the run created exactly one file (shown in the label). */
	createdName?: string
	/** Command line of the run's still-running command, if any. */
	liveCommand?: string
	running: boolean
	label: string
}

/** A run of action rows, tagged so the renderer can tell it from a browser session. */
export type ActionGroup = ClineMessage[] & { _isActionGroup: true; _summary: ActionGroupSummary }

export function isActionGroup(item: ClineMessage | ClineMessage[]): item is ActionGroup {
	return Array.isArray(item) && (item as ActionGroup)._isActionGroup === true
}

const FILE_TOOLS = new Set(["editedExistingFile", "newFileCreated", "fileDeleted"])
const READ_TOOLS = new Set(["readFile", "listFilesTopLevel", "listFilesRecursive", "listCodeDefinitionNames", "searchFiles"])

/** `say` kinds that belong to an action run rather than to the prose. */
const ACTION_SAYS = new Set([
	"command",
	"command_output",
	"tool",
	"use_mcp_server",
	"browser_action",
	"browser_action_launch",
	"browser_action_result",
	"hook_status",
	"hook_output_stream",
])

function basename(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`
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
		if (message.say === "command") {
			commands++
			if (message.partial) {
				const { command } = parseCommandText(message.text)
				// The model's own sentence wins; the derived label is the fallback.
				liveCommand =
					message.commandDescription?.trim() || describeCommand(command) || command.split("\n")[0].replace(/^`|`$/g, "")
			}
			continue
		}
		if (message.say === "command_output") {
			continue
		}
		if (message.say === "tool") {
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
				const stats = parseDiffStats(parseDiff(tool.diff))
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
		createdName,
		liveCommand,
		running,
		label,
	}
}

/**
 * Replaces runs of two or more action rows with a single summary group. A run
 * of one row is left alone: the row itself is the summary ("Edit path +3" reads
 * better than "Edited 1 file ›"). Pending asks and browser sessions break runs
 * and are never folded.
 */
export function groupActionRuns(items: (ClineMessage | ClineMessage[])[]): (ClineMessage | ClineMessage[])[] {
	const result: (ClineMessage | ClineMessage[])[] = []
	let run: ClineMessage[] = []
	let previousWasCommand = false

	const flush = () => {
		if (run.length === 1) {
			result.push(run[0])
		} else if (run.length > 1) {
			const group = [...run] as ActionGroup
			group._isActionGroup = true
			group._summary = summarizeActions(run)
			result.push(group)
		}
		run = []
		previousWasCommand = false
	}

	for (const item of items) {
		if (Array.isArray(item)) {
			// A browser session is its own row; it ends any action run.
			flush()
			result.push(item)
			continue
		}
		if (item.type !== "say" || !ACTION_SAYS.has(item.say ?? "")) {
			flush()
			result.push(item)
			continue
		}
		// The output row repeats what the combined command row already shows.
		if (item.say === "command_output" && previousWasCommand) {
			continue
		}
		run.push(item)
		previousWasCommand = item.say === "command"
	}
	flush()
	return result
}
