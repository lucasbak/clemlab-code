import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { getTaskDiffStats } from "../diffStats"

const toolMessage = (tool: Record<string, unknown>): ClineMessage =>
	({ ts: 1, type: "say", say: "tool", text: JSON.stringify(tool) }) as ClineMessage

describe("getTaskDiffStats", () => {
	it("sums added and removed lines across search/replace edits", () => {
		const messages = [
			toolMessage({
				tool: "editedExistingFile",
				path: "src/a.ts",
				diff: "------- SEARCH\nconst a = 1\n=======\nconst a = 2\nconst b = 3\n+++++++ REPLACE",
			}),
			toolMessage({
				tool: "editedExistingFile",
				path: "src/b.ts",
				diff: "------- SEARCH\nold 1\nold 2\n=======\nnew 1\n+++++++ REPLACE",
			}),
		]

		expect(getTaskDiffStats(messages)).toEqual({ additions: 3, deletions: 3 })
	})

	it("counts new files by their line count", () => {
		const messages = [toolMessage({ tool: "newFileCreated", path: "src/new.ts", content: "a\nb\nc" })]

		expect(getTaskDiffStats(messages)).toEqual({ additions: 3, deletions: 0 })
	})

	it("ignores non-edit tools, malformed payloads and non-tool messages", () => {
		const messages = [
			{ ts: 1, type: "say", say: "text", text: "hello" },
			{ ts: 2, type: "say", say: "tool", text: "not json" },
			toolMessage({ tool: "readFile", path: "src/a.ts", content: "a\nb" }),
			toolMessage({ tool: "editedExistingFile", path: "src/a.ts" }),
		] as ClineMessage[]

		expect(getTaskDiffStats(messages)).toEqual({ additions: 0, deletions: 0 })
	})
})
