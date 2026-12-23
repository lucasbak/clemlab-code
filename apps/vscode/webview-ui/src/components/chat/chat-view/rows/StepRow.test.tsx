import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { parseCommandText, parseDiff, parseSubagentPrompts, parseSubagentStatus } from "./conversation"
import { isStepRowMessage, StepRow } from "./StepRow"

describe("step row parsers", () => {
	it("splits a combined command row into command and output", () => {
		expect(parseCommandText("npm test\nOutput:\n1 passing")).toEqual({
			command: "npm test",
			output: "1 passing",
		})
		expect(parseCommandText("git status")).toEqual({ command: "git status", output: "" })
	})

	it("counts adds and removes in a SEARCH/REPLACE diff", () => {
		const lines = parseDiff(["------- SEARCH", "keep", "gone", "=======", "keep", "added", "+++++++ REPLACE"].join("\n"))
		expect(lines.filter((l) => l.kind === "remove").map((l) => l.text)).toEqual(["keep", "gone"])
		expect(lines.filter((l) => l.kind === "add").map((l) => l.text)).toEqual(["keep", "added"])
	})

	it("decodes subagent prompts and status payloads", () => {
		expect(parseSubagentPrompts(JSON.stringify({ prompts: ["a", "b"] }))).toEqual(["a", "b"])
		expect(parseSubagentPrompts("not json")).toEqual([])
		expect(
			parseSubagentStatus({
				ts: 1,
				type: "say",
				say: "subagent",
				text: JSON.stringify({ status: "running", total: 1, completed: 0, items: [] }),
			})?.status,
		).toBe("running")
	})
})

describe("isStepRowMessage", () => {
	it("claims only the ported say kinds", () => {
		expect(isStepRowMessage({ ts: 1, type: "say", say: "command", text: "ls" })).toBe(true)
		expect(isStepRowMessage({ ts: 1, type: "say", say: "tool", text: "{}" })).toBe(true)
		// Asks and the rows that still carry webview affordances stay on ChatRow.
		expect(isStepRowMessage({ ts: 1, type: "ask", ask: "command", text: "ls" })).toBe(false)
		expect(isStepRowMessage({ ts: 1, type: "say", say: "text", text: "hello" })).toBe(false)
		expect(isStepRowMessage({ ts: 1, type: "say", say: "reasoning", text: "hmm", partial: true })).toBe(false)
		expect(isStepRowMessage({ ts: 1, type: "say", say: "user_feedback", text: "hi" })).toBe(false)
	})
})

describe("StepRow", () => {
	it("renders a command as a one-line step row with its output collapsed", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "command", text: "npm test\nOutput:\nline one\nline two" }} />)

		expect(screen.getByText("Bash")).toBeTruthy()
		expect(screen.getByText("npm test")).toBeTruthy()
		expect(screen.getByText("2 lines")).toBeTruthy()
		// Output stays collapsed until the row is opened.
		expect(screen.queryByText("line one")).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText(/line one/)).toBeTruthy()
	})

	it("renders a file edit as Edit <path> with diff stats", () => {
		render(
			<StepRow
				message={{
					ts: 1,
					type: "say",
					say: "tool",
					text: JSON.stringify({
						tool: "editedExistingFile",
						path: "src/app.ts",
						diff: ["------- SEARCH", "old", "=======", "new", "+++++++ REPLACE"].join("\n"),
					}),
				}}
			/>,
		)

		expect(screen.getByText("Edit")).toBeTruthy()
		// The directory stays quiet so the file name reads first.
		expect(screen.getByText("src/")).toBeTruthy()
		expect(screen.getByText("app.ts")).toBeTruthy()
		expect(screen.getByText("+1 -1")).toBeTruthy()
	})

	it("falls back to a raw payload row for an unparseable tool message", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "tool", text: "not json" }} />)

		expect(screen.getByText("tool")).toBeTruthy()
		expect(screen.getByText("not json")).toBeTruthy()
	})
})
