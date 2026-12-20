import type { ClineMessage, ClineSayTool } from "@shared/ExtensionMessage"
import { parsePatch } from "@/components/chat/DiffEditRow"

/** Added/removed line totals for the task header's `+N −M` chip. */
export interface TaskDiffStats {
	additions: number
	deletions: number
}

/**
 * Tool payloads that carry a patch (`diff`) or a whole new file (`content`) that
 * `parsePatch` can count. Deletions are skipped: a `fileDeleted` payload is the
 * removed file body, which the fallback parser would count as additions.
 */
const COUNTED_TOOLS = new Set<ClineSayTool["tool"]>(["editedExistingFile", "newFileCreated"])

/**
 * Sums the added/removed lines of every file edit in a task transcript. Reuses
 * the inline diff row's parser so the header chip and the per-file stats agree.
 */
export function getTaskDiffStats(messages: ClineMessage[]): TaskDiffStats {
	let additions = 0
	let deletions = 0

	for (const message of messages) {
		if (message.type !== "say" || message.say !== "tool" || !message.text) {
			continue
		}

		let tool: ClineSayTool
		try {
			tool = JSON.parse(message.text) as ClineSayTool
		} catch {
			continue
		}

		if (!COUNTED_TOOLS.has(tool.tool)) {
			continue
		}

		const patch = tool.diff ?? tool.content
		if (!patch) {
			continue
		}

		for (const file of parsePatch(patch, tool.path ?? "").parsedFiles) {
			additions += file.additions
			deletions += file.deletions
		}
	}

	return { additions, deletions }
}
