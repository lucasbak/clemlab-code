import type { ClineMessage } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
	describeCommand,
	narrationMap,
	parseCommandText,
	parseDiff,
	parseSubagentPrompts,
	parseSubagentStatus,
	summarizeNarration,
} from "./conversation"
import { groupActionRuns, isActionGroup, summarizeActions } from "./grouping"
import { StepRow } from "./StepRow"

describe("step row parsers", () => {
	it("splits a combined command row into command and output", () => {
		expect(parseCommandText("npm test\nOutput:\n1 passing")).toEqual({
			command: "npm test",
			output: "1 passing",
		})
		expect(parseCommandText("git status")).toEqual({ command: "git status", output: "" })
	})

	it("derives a short command description without the cd/timeout noise", () => {
		expect(
			describeCommand("cd /home/lbakalian/clemlab-code && timeout 120 bunx biome lint --max-diagnostics=200 webview-ui"),
		).toBe("Lint")
		expect(describeCommand("git commit -q -m 'msg'")).toBe("Commit")
		expect(describeCommand("npm test")).toBe("Run the tests")
		expect(describeCommand("FOO=bar ./node_modules/.bin/vitest run")).toBe("Run the tests")
		expect(describeCommand("`pwd`")).toBe("Print the working directory")
		expect(describeCommand("")).toBe("")
	})

	it("keeps the operand when a command starts with flags instead of showing only the program", () => {
		expect(describeCommand("head -5 /tmp/vsix49.log")).toBe("Read /tmp/vsix49.log")
		expect(describeCommand("tail -3 /tmp/build.log")).toBe("Read /tmp/build.log")
		expect(describeCommand("sed -n '1,12p' /tmp/build.log")).toBe("Read /tmp/build.log")
		expect(describeCommand("ls -la ~/.cline/data/logs")).toBe("List ~/.cline/data/logs")
		expect(describeCommand("ls -la")).toBe("List")
		// The row says what is being done, not the program that does it.
		expect(describeCommand("ls -l /xxxx/yyyy")).toBe("List /xxxx/yyyy")
		expect(describeCommand("wc -l apps/vscode/package.json")).toBe("Count lines in apps/vscode/package.json")
		expect(describeCommand("chmod +x /home/lbakalian/bin/cline-telegram.sh")).toBe(
			"Change permissions on /home/lbakalian/bin/cline-telegram.sh",
		)
	})

	it("labels a chain by its action, not by the tail that trims output", () => {
		expect(describeCommand("cd /repo && git push origin main 2>&1 | tail -6")).toBe("Push origin main")
		expect(describeCommand("env | grep -i -E 'vsce|ovsx' | sed 's/=.*/=<set>/'")).toBe("Search for vsce|ovsx")
		expect(describeCommand("grep -rn 'narration' apps/vscode/webview-ui/src | head -20")).toBe(
			"Search for narration in apps/vscode/webview-ui/src",
		)
		expect(describeCommand("sed 's/=.*/=<set>/'")).toBe("Rewrite")
		expect(describeCommand("python3 -c \"print('a | b')\"")).toBe("Run a python script")
		expect(describeCommand("cd /repo")).toBe("cd /repo")
	})

	it("reads a test run as the tests it runs, not as the runner", () => {
		expect(describeCommand("bun test src/remote")).toBe("Run the tests in src/remote")
		expect(describeCommand("bunx vitest run src/sdk/SdkController.tabs.test.ts")).toBe(
			"Run the tests in src/sdk/SdkController.tabs.test.ts",
		)
		expect(describeCommand("bunx tsc --noEmit")).toBe("Type-check")
		expect(describeCommand("bunx biome check webview-ui")).toBe("Lint webview-ui")
		expect(describeCommand("bunx biome format --write webview-ui")).toBe("Format")
		expect(describeCommand("bun run publish:marketplace")).toBe("Run publish:marketplace")
		expect(describeCommand("python3 /tmp/narr2.ts")).toBe("Run /tmp/narr2.ts")
		expect(describeCommand("git status --porcelain")).toBe("Check git status")
		expect(describeCommand("git add -A")).toBe("Stage changes")
	})

	it("counts the commands of a batch instead of naming only the last one", () => {
		const batch = [
			"cd /repo && git push origin main 2>&1 | tail -6",
			"cd /repo/apps/vscode && sed -n 1,40p scripts/publish-marketplace.mjs",
			"env | grep -i -E 'vsce|ovsx|marketplace' | sed 's/=.*/=<set>/'",
		].join(" && ")
		expect(describeCommand(batch)).toBe("Push origin main +2 more")
	})

	it("summarizes what the assistant said or thought before a command", () => {
		expect(summarizeNarration("Let me look at what actually renders that row.")).toBe(
			"Let me look at what actually renders that row",
		)
		// Thinking blocks end with the intent, so the last sentence wins.
		expect(summarizeNarration("The label is wrong. I need to read the row component.\n\nLet me check the CSS.")).toBe(
			"Let me check the CSS",
		)
		// A throwaway tail ("OK.") does not become the label.
		expect(summarizeNarration("Let me check which bundle shipped. OK.")).toBe("Let me check which bundle shipped")
		// A terse tail that says nothing on its own falls back to the sentence before it.
		expect(summarizeNarration("Let me verify the installed bundles. Let me check.")).toBe(
			"Let me verify the installed bundles",
		)
		// When every sentence is terse, the last one is still the label.
		expect(summarizeNarration("Hmm. Let me check.")).toBe("Let me check")
		// Fenced code and markdown noise never reach the row.
		expect(summarizeNarration("Run this:\n\n```bash\nhead -3 /tmp/x.log\n```\n\nThen read the log tail.")).toBe(
			"Then read the log tail",
		)
		expect(summarizeNarration("**Check** the `push` output.")).toBe("Check the push output")
		// A question keeps its mark.
		expect(summarizeNarration("Why is the row label wrong?")).toBe("Why is the row label wrong?")
		expect(summarizeNarration("   \n\n")).toBe("")
		expect(summarizeNarration(undefined)).toBe("")
	})

	it("labels each command row with the narration that introduced it", () => {
		const narrations = narrationMap([
			{ ts: 1, type: "say", say: "reasoning", text: "Let me check which bundle shipped." },
			// An empty streamed text block must not erase the thinking above it.
			{ ts: 2, type: "say", say: "text", text: "\n\n" },
			{ ts: 3, type: "say", say: "command", text: "head -3 /tmp/vsix51.log" },
			// The narration is consumed: the next command falls back to its own label.
			{ ts: 4, type: "say", say: "command", text: "ls -la" },
			// A tool row ends the turn's narration.
			{ ts: 5, type: "say", say: "text", text: "Now the stylesheet." },
			{ ts: 6, type: "say", say: "tool", text: JSON.stringify({ tool: "readFile", path: "a.css" }) },
			{ ts: 7, type: "say", say: "command", text: "grep -n padding a.css" },
			// Prose after a user prompt starts a fresh narration.
			{ ts: 8, type: "ask", ask: "tool", text: "" },
			{ ts: 9, type: "say", say: "text", text: "Rerunning the suite." },
			{ ts: 10, type: "say", say: "command", text: "bun test" },
		])
		expect(narrations.get(3)).toBe("Let me check which bundle shipped")
		expect(narrations.get(4)).toBeUndefined()
		expect(narrations.get(7)).toBeUndefined()
		expect(narrations.get(10)).toBe("Rerunning the suite")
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

describe("groupActionRuns", () => {
	const command = (ts: number, text: string, partial?: boolean) => ({
		ts,
		type: "say" as const,
		say: "command" as const,
		text,
		partial,
	})
	const prose = (ts: number) => ({ ts, type: "say" as const, say: "text" as const, text: "hi" })

	it("folds a run of two or more actions into one summary group", () => {
		const grouped = groupActionRuns([command(1, "ls"), command(2, "pwd"), prose(3)])
		expect(grouped).toHaveLength(2)
		expect(isActionGroup(grouped[0] as never)).toBe(true)
		if (isActionGroup(grouped[0] as never)) {
			expect(grouped[0]._summary.commands).toBe(2)
			expect(grouped[0]._summary.label).toBe("ran 2 commands")
		}
	})

	it("leaves a single action row alone", () => {
		const grouped = groupActionRuns([prose(1), command(2, "ls")])
		expect(grouped).toHaveLength(2)
		expect(isActionGroup(grouped[1] as never)).toBe(false)
	})

	it("drops a command_output row that repeats the combined command row", () => {
		const grouped = groupActionRuns([
			command(1, "npm test\nOutput:\nok"),
			{ ts: 2, type: "say", say: "command_output", text: "ok" },
			prose(3),
		])
		expect(grouped).toHaveLength(2)
	})

	it("summarizes file edits with their diff totals", () => {
		const summary = summarizeActions([
			{
				ts: 1,
				type: "say",
				say: "tool",
				text: JSON.stringify({
					tool: "editedExistingFile",
					path: "a.ts",
					diff: ["------- SEARCH", "old", "=======", "new", "new2", "+++++++ REPLACE"].join("\n"),
				}),
			},
			{ ts: 2, type: "say", say: "command", text: "ls" },
		])
		expect(summary.label).toBe("Edited 1 file, ran 1 command")
		expect(summary.adds).toBe(2)
		expect(summary.removes).toBe(1)
	})

	it("reports a still-running command in the label inputs", () => {
		const summary = summarizeActions([command(1, "npm test", true)])
		expect(summary.running).toBe(true)
		expect(summary.liveCommand).toBe("Run the tests")
	})

	it("prefers the model's sentence over the derived label for a running command", () => {
		const summary = summarizeActions([
			{
				...command(1, "cd /repo && timeout 120 bunx biome lint", true),
				commandDescription: "Check the webview for lint errors",
			},
		])
		expect(summary.liveCommand).toBe("Check the webview for lint errors")
	})
})

describe("StepRow", () => {
	it("renders a command as a one-line step row with its output collapsed", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "command", text: "npm test\nOutput:\nline one\nline two" }} />)

		expect(screen.getByText("Bash")).toBeTruthy()
		expect(screen.getByText("Run the tests")).toBeTruthy()
		expect(screen.getByText("2 lines")).toBeTruthy()
		// Output stays collapsed until the row is opened.
		expect(screen.queryByText("line one")).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText(/line one/)).toBeTruthy()
	})

	it("shows a description in the head and keeps the raw command behind the fold", () => {
		render(
			<StepRow
				message={{
					ts: 1,
					type: "say",
					say: "command",
					text: "cd /home/lbakalian/clemlab-code && bunx biome lint --max-diagnostics=200 webview-ui\nOutput:\nChecked 42 files",
				}}
			/>,
		)

		expect(screen.getByText("Lint")).toBeTruthy()
		expect(screen.queryByText(/cd \/home\/lbakalian/)).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText("Command")).toBeTruthy()
		expect(screen.getByText(/cd \/home\/lbakalian/)).toBeTruthy()
		expect(screen.getByText("Output")).toBeTruthy()
		expect(screen.getByText(/Checked 42 files/)).toBeTruthy()
	})

	it("shows the model's sentence in the head and keeps the raw command behind the fold", () => {
		render(
			<StepRow
				message={{
					ts: 1,
					type: "say",
					say: "command",
					text: "cd /home/lbakalian/clemlab-code && bunx biome lint --max-diagnostics=200 webview-ui\nOutput:\nChecked 42 files",
					commandDescription: "Check the webview for lint errors",
				}}
			/>,
		)

		expect(screen.getByText("Check the webview for lint errors")).toBeTruthy()
		// The derived program-name label is the fallback, not a second line.
		expect(screen.queryByText("bunx biome lint")).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText("Command")).toBeTruthy()
		expect(screen.getByText(/cd \/home\/lbakalian/)).toBeTruthy()
		expect(screen.getByText("Output")).toBeTruthy()
		expect(screen.getByText(/Checked 42 files/)).toBeTruthy()
	})

	it("labels a command row with the narration before it when the model sent no description", () => {
		render(
			<StepRow
				message={{ ts: 1, type: "say", say: "command", text: "head -3 /tmp/vsix51.log\nOutput:\na\nb\nc" }}
				narration="Let me check which bundle shipped"
			/>,
		)

		expect(screen.getByText("Let me check which bundle shipped")).toBeTruthy()
		// The command-derived label is the fallback, not a second line.
		expect(screen.queryByText("head /tmp/vsix51.log")).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText(/head -3 \/tmp\/vsix51\.log/)).toBeTruthy()
	})

	it("prefers the model's own sentence over the narration", () => {
		render(
			<StepRow
				message={{
					ts: 1,
					type: "say",
					say: "command",
					text: "head -3 /tmp/vsix51.log",
					commandDescription: "Check the packaged log",
				}}
				narration="Let me check which bundle shipped"
			/>,
		)

		expect(screen.getByText("Check the packaged log")).toBeTruthy()
		expect(screen.queryByText("Let me check which bundle shipped")).toBeNull()
	})

	it("renders nothing for an empty text block between steps", () => {
		const { container } = render(<StepRow message={{ ts: 1, type: "say", say: "text", text: "\n\n" }} />)
		expect(container.firstChild).toBeNull()
	})

	it("folds a bare command_output stream behind one line", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "command_output", text: "webpack compiled\nwatch mode on" }} />)

		expect(screen.getByText("Output")).toBeTruthy()
		expect(screen.getByText("2 lines")).toBeTruthy()
		expect(screen.queryByText(/webpack compiled/)).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText(/webpack compiled/)).toBeTruthy()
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

describe("a command the turn is waiting on", () => {
	const running: ClineMessage = {
		ts: 1,
		type: "say",
		say: "command",
		text: "npm run dev\nOutput:\nready on :3000",
		partial: true,
	}

	it("offers Run in background on the running row and hands the click to the handler", () => {
		const onProceedWhileRunning = vi.fn()
		render(<StepRow actions={{ onProceedWhileRunning }} message={running} />)

		const action = screen.getByRole("button", { name: "Run in background" })
		fireEvent.click(action)

		expect(onProceedWhileRunning).toHaveBeenCalledTimes(1)
	})

	it("offers nothing on a finished command row", () => {
		render(<StepRow actions={{ onProceedWhileRunning: vi.fn() }} message={{ ...running, partial: false }} />)

		expect(screen.queryByRole("button", { name: "Run in background" })).toBeNull()
	})

	it("offers nothing while no foreground command is awaited", () => {
		render(<StepRow message={running} />)

		expect(screen.queryByRole("button", { name: "Run in background" })).toBeNull()
	})
})

describe("prose, user and ask rows", () => {
	it("renders assistant prose as markdown with the meta line", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "text", text: "All **done** here" }} />)

		expect(screen.getByText("done")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy()
	})

	it("renders a completion row with the Task completed badge", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "completion_result", text: "Finished" }} />)

		expect(screen.getByText("Task completed")).toBeTruthy()
		expect(screen.getByText("Finished")).toBeTruthy()
	})

	it("renders nothing for the SDK's empty turn-final completion ask", () => {
		// The host appends ask:"completion_result" with no text after every clean turn;
		// rendered, it was a bare "1 hour ago" under the completion row's own meta line.
		const { container } = render(
			<StepRow message={{ ts: 1, type: "ask", ask: "completion_result", text: "", createdAt: 1 }} />,
		)
		expect(container.firstChild).toBeNull()
	})

	it("renders the user prompt as a bubble with its attachments", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "user_feedback", text: "Fix the test", files: ["src/a.ts"] }} />)

		expect(screen.getByText("Fix the test")).toBeTruthy()
		expect(screen.getByText("a.ts")).toBeTruthy()
	})

	it("renders a failed request as an error row with its details collapsed", () => {
		render(<StepRow message={{ ts: 1, type: "say", say: "error", text: JSON.stringify({ message: "boom", code: 500 }) }} />)

		expect(screen.getByText("Error")).toBeTruthy()
		expect(screen.getByText("boom")).toBeTruthy()
		expect(screen.queryByText(/500/)).toBeNull()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByText(/500/)).toBeTruthy()
	})

	it("renders a followup ask as its question with option buttons", () => {
		render(
			<StepRow
				message={{
					ts: 1,
					type: "ask",
					ask: "followup",
					text: JSON.stringify({ question: "Which file?", options: ["a.ts", "b.ts"] }),
				}}
			/>,
		)

		expect(screen.getByText("Which file?")).toBeTruthy()
		expect(screen.getByRole("button", { name: "a.ts" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "b.ts" })).toBeTruthy()
	})

	it("renders a resume ask as its own row (no synthetic resume button)", () => {
		render(<StepRow message={{ ts: 1, type: "ask", ask: "resume_task", text: "" }} />)

		expect(screen.getByText("Resume the task")).toBeTruthy()
	})
	it("names a compaction divider by its status instead of placeholder counts", () => {
		const compaction = (info: Record<string, unknown>) => ({
			ts: 1,
			type: "say" as const,
			say: "compaction",
			text: JSON.stringify(info),
		})

		const started = render(<StepRow message={compaction({ status: "started", mode: "auto" })} />)
		expect(screen.getByText("Auto compacting context…")).toBeTruthy()
		expect(screen.queryByText(/\?/)).toBeNull()
		started.unmount()

		const skipped = render(<StepRow message={compaction({ status: "skipped", mode: "auto" })} />)
		expect(screen.getByText("Compaction skipped")).toBeTruthy()
		expect(screen.queryByText(/\?/)).toBeNull()
		skipped.unmount()

		const completed = render(
			<StepRow
				message={compaction({
					status: "completed",
					mode: "manual",
					tokensBefore: 48_200,
					tokensAfter: 3_100,
					messagesBefore: 42,
					messagesAfter: 12,
				})}
			/>,
		)
		expect(screen.getByText("Context compacted (manual) · 48.2k → 3.1k tokens · 42 → 12 messages")).toBeTruthy()
		completed.unmount()
	})
})
