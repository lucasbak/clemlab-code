import { describe, expect, test } from "bun:test"
import { type ClineMessage, parseSayTool } from "../conversation"
import { groupTranscript, summarizeActions, transcriptDiffTotals } from "../grouping"

const say = (ts: number, kind: string, text?: string, extra: Partial<ClineMessage> = {}): ClineMessage => ({
	ts,
	type: "say",
	say: kind,
	text,
	...extra,
})
const ask = (ts: number, kind: string, text?: string, extra: Partial<ClineMessage> = {}): ClineMessage => ({
	ts,
	type: "ask",
	ask: kind,
	text,
	...extra,
})

const command = (ts: number, cmd: string, extra: Partial<ClineMessage> = {}) => say(ts, "command", `\`${cmd}\`\noutput`, extra)
const tool = (ts: number, payload: Record<string, unknown>, extra: Partial<ClineMessage> = {}) =>
	say(ts, "tool", JSON.stringify(payload), extra)

describe("groupTranscript", () => {
	test("collapses a run of commands into one summary row", () => {
		const items = groupTranscript([
			say(1, "task", "do the thing"),
			command(2, "ls"),
			command(3, "pwd"),
			command(4, "whoami"),
			say(5, "text", "Done."),
		])
		expect(items.map((item) => item.kind)).toEqual(["message", "group", "message"])
		const group = items[1]
		expect(group.kind).toBe("group")
		if (group.kind === "group") {
			expect(group.summary.label).toBe("ran 3 commands")
			expect(group.rows).toHaveLength(3)
		}
	})

	test("a single action row is not wrapped in a summary", () => {
		const items = groupTranscript([command(2, "ls"), say(3, "text", "ok")])
		expect(items.map((item) => item.kind)).toEqual(["message", "message"])
	})

	test("drops the command_output row that repeats a combined command row", () => {
		const items = groupTranscript([command(2, "ls"), say(3, "command_output", "file.txt")])
		expect(items).toHaveLength(1)
		expect(items[0].kind).toBe("message")
	})

	test("the pending ask is never collapsed into a run", () => {
		const items = groupTranscript([command(2, "ls"), ask(3, "command", "`rm -rf tmp`"), command(4, "pwd")], 3)
		expect(items.map((item) => item.kind)).toEqual(["message", "message", "message"])
		expect(items[1].kind === "message" && items[1].message.ts).toBe(3)
	})

	test("folds consecutive model calls into one divider", () => {
		const items = groupTranscript([
			say(1, "api_req_started", JSON.stringify({ request: "a" })),
			say(2, "api_req_finished", JSON.stringify({ cost: 0.01 })),
			say(3, "api_req_started", JSON.stringify({ request: "b" })),
			say(4, "text", "hi"),
		])
		expect(items.map((item) => item.kind)).toEqual(["api", "message"])
	})

	test("absorbs the model calls a run produced instead of splitting it with dividers", () => {
		// The shape the SDK emits: one api_req_started per model call, each followed
		// by the command it produced. The run must stay one row, with the calls and
		// tokens on its summary — not a divider wedged between the commands.
		const items = groupTranscript([
			say(1, "task", "do it"),
			say(2, "api_req_started", JSON.stringify({ tokensIn: 1000, tokensOut: 100, cost: 0.02 })),
			command(3, "ls"),
			say(4, "api_req_started", JSON.stringify({ tokensIn: 2000, tokensOut: 200, cost: 0.03 })),
			command(5, "pwd"),
			say(6, "text", "done"),
		])
		expect(items.map((item) => item.kind)).toEqual(["message", "group", "message"])
		const group = items[1]
		if (group.kind === "group") {
			expect(group.summary.label).toBe("ran 2 commands")
			expect(group.summary.calls).toBe(2)
			expect(group.summary.tokens).toBe(3300)
			expect(group.summary.cost).toBeCloseTo(0.05)
			expect(group.rows.map((row) => row.ts)).toEqual([3, 5])
		}
	})

	test("a model call before a single action stays attached to it (no stray divider)", () => {
		const items = groupTranscript([
			say(1, "api_req_started", JSON.stringify({ tokensIn: 10, tokensOut: 5 })),
			command(2, "ls"),
			say(3, "text", "ok"),
		])
		expect(items.map((item) => item.kind)).toEqual(["message", "message"])
	})

	test("keeps a failed model call as its own row", () => {
		const items = groupTranscript([
			say(1, "api_req_started", JSON.stringify({ streamingFailedMessage: "boom" })),
			say(2, "text", "hi"),
		])
		expect(items.map((item) => item.kind)).toEqual(["message", "message"])
	})

	test("summarizes file edits with a diff total", () => {
		const items = groupTranscript([
			tool(1, { tool: "editedExistingFile", path: "/repo/a.ts", diff: "@@\n+one\n+two\n-three\n" }),
			tool(2, { tool: "editedExistingFile", path: "/repo/b.ts", diff: "@@\n+four\n" }),
			command(3, "npm test"),
		])
		expect(items).toHaveLength(1)
		const group = items[0]
		expect(group.kind).toBe("group")
		if (group.kind === "group") {
			expect(group.summary.label).toBe("Edited 2 files, ran 1 command")
			expect(group.summary.adds).toBe(3)
			expect(group.summary.removes).toBe(1)
		}
	})
})

describe("summarizeActions", () => {
	test("names a single created file", () => {
		const summary = summarizeActions([
			tool(1, { tool: "newFileCreated", path: "/repo/src/new-thing.ts", diff: "+x\n" }),
			command(2, "npm test"),
		])
		expect(summary.label).toBe("Created new-thing.ts, ran 1 command")
		expect(summary.created).toBe(1)
	})

	test("counts reads and other steps separately from edits", () => {
		const summary = summarizeActions([
			tool(1, { tool: "readFile", path: "/repo/a.ts" }),
			tool(2, { tool: "searchFiles", path: "/repo" }),
			tool(3, { tool: "webFetch", path: "" }),
		])
		expect(summary.label).toBe("read 2 files, 1 step")
	})

	test("flags a run whose tail is still streaming", () => {
		const summary = summarizeActions([command(1, "npm test", { partial: true })])
		expect(summary.running).toBe(true)
		expect(summary.liveCommand).toBe("npm test")
	})

	test("prefers the model's sentence over the raw command line while running", () => {
		const summary = summarizeActions([
			command(1, "npm test", { partial: true, commandDescription: "Run the unit tests to check the fix" }),
		])
		expect(summary.liveCommand).toBe("Run the unit tests to check the fix")
	})
})

describe("transcriptDiffTotals", () => {
	test("sums added and removed lines across edited and created files", () => {
		const totals = transcriptDiffTotals([
			say(1, "task", "do the thing"),
			tool(2, { tool: "editedExistingFile", path: "/repo/a.ts", diff: "@@\n-old\n+new\n+more\n" }),
			tool(3, { tool: "newFileCreated", path: "/repo/b.ts", diff: "+++\n+one\n" }),
			tool(4, { tool: "readFile", path: "/repo/c.ts" }),
			command(5, "npm test"),
		])
		expect(totals).toEqual({ adds: 3, removes: 1 })
	})

	test("counts a deleted file's removed lines and skips payloads without a path", () => {
		const totals = transcriptDiffTotals([
			tool(1, { tool: "fileDeleted", path: "/repo/gone.ts", diff: "-a\n-b\n" }),
			tool(2, { tool: "editedExistingFile", diff: "+orphan\n" }),
			tool(3, { tool: "webFetch", path: "" }),
		])
		expect(totals).toEqual({ adds: 0, removes: 2 })
	})

	test("returns zeros for an empty transcript", () => {
		expect(transcriptDiffTotals([])).toEqual({ adds: 0, removes: 0 })
	})
})

describe("parseSayTool payloads used by the grouping", () => {
	test("reads the tool name and path from the JSON payload", () => {
		const parsed = parseSayTool(tool(1, { tool: "newFileCreated", path: "/repo/x.ts" }))
		expect(parsed?.tool).toBe("newFileCreated")
		expect(parsed?.path).toBe("/repo/x.ts")
	})
})
