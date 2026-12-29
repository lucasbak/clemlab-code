import { describe, expect, test } from "bun:test"
import {
	attachmentCountLabel,
	type ClineMessage,
	decideTranscriptCompleteness,
	describeCommand,
	type ExtensionState,
	emptyCompleteness,
	findPendingAsk,
	formatClockTime,
	formatCompactCount,
	formatElapsed,
	formatRelativeTime,
	hasNothingShared,
	hasSharedFocusedConversation,
	isTurnRunning,
	mergeFetchedMessages,
	mergeMessages,
	narrationMap,
	parseAskQuestion,
	parsePlanModeResponse,
	prependOlderMessages,
	prunePartials,
	type QueuedPrompt,
	queuedSummary,
	summarizeNarration,
	TRANSCRIPT_SETTLE_MS,
} from "../conversation"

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

describe("isTurnRunning", () => {
	test("uses the host's turn phase when present", () => {
		// A finished answer whose tail is a reasoning/text row, not a completion row.
		const finished = [say(1, "task", "do it"), say(2, "text", "done"), say(3, "reasoning", "thinking")]
		const streaming: ExtensionState = { turnState: { phase: "streaming", seq: 4 } }
		const completed: ExtensionState = { turnState: { phase: "completed", seq: 5 } }
		const idle: ExtensionState = { turnState: { phase: "idle", seq: 6 } }
		const awaiting: ExtensionState = { turnState: { phase: "awaiting_followup", seq: 7 } }
		expect(isTurnRunning(streaming, finished, true)).toBe(true)
		expect(isTurnRunning(completed, finished, true)).toBe(false)
		expect(isTurnRunning(idle, finished, true)).toBe(false)
		expect(isTurnRunning(awaiting, finished, true)).toBe(false)
	})

	test("falls back to the transcript tail on classic hosts", () => {
		const state: ExtensionState = {}
		expect(isTurnRunning(state, [say(1, "task"), say(2, "text", "working")], true)).toBe(true)
		expect(isTurnRunning(state, [say(1, "task"), say(2, "completion_result", "done")], true)).toBe(false)
		expect(isTurnRunning(state, [say(1, "task"), ask(2, "followup", "next?")], true)).toBe(false)
		expect(isTurnRunning(state, [], false)).toBe(false)
	})
})

describe("findPendingAsk", () => {
	test("prefers the ask anchored by turnState", () => {
		const messages = [say(1, "task"), ask(2, "tool", "{}"), say(3, "text", "…")]
		const pending = findPendingAsk(messages, { phase: "awaiting_approval", anchorTs: 2, seq: 7 })
		expect(pending?.ts).toBe(2)
	})

	test("falls back to a non-partial ask at the tail", () => {
		expect(findPendingAsk([say(1, "task"), ask(2, "command", "ls")])?.ask).toBe("command")
		expect(findPendingAsk([say(1, "task"), { ...ask(2, "command", "ls"), partial: true }])).toBeUndefined()
		expect(findPendingAsk([say(1, "task"), say(2, "text", "done")])).toBeUndefined()
	})
})

describe("mergeMessages (partial stream over the transcript)", () => {
	test("a streamed row the transcript has not delivered yet is shown", () => {
		const merged = mergeMessages([say(1, "task", "hi")], { 2: say(2, "text", "streaming", { partial: true }) })
		expect(merged.map((m) => m.ts)).toEqual([1, 2])
	})

	test("a finalized row is never replaced by a late partial", () => {
		const base = [say(1, "task", "hi"), say(2, "text", "final answer", { partial: false, seq: 9 })]
		const merged = mergeMessages(base, { 2: say(2, "text", "stale partial", { partial: true, seq: 8 }) })
		expect(merged[1].text).toBe("final answer")
	})

	test("between two partial copies the newer seq wins", () => {
		const base = [say(2, "text", "older", { partial: true, seq: 5 })]
		const newer = mergeMessages(base, { 2: say(2, "text", "newer", { partial: true, seq: 7 }) })
		expect(newer[0].text).toBe("newer")
		const older = mergeMessages(base, { 2: say(2, "text", "older still", { partial: true, seq: 3 }) })
		expect(older[0].text).toBe("older")
	})

	test("keeps the transcript order even when ts values are out of order", () => {
		// A host that mints one row from the wall clock (e.g. a user prompt) gives
		// it a ts past every counter-minted row. The conversation order is the
		// array order, not the ts order, so the prompt must stay in the middle.
		const base = [
			say(1_700_000_000_001, "task", "start"),
			say(1_797_760_754_137, "user_feedback", "follow-up"),
			say(1_700_000_000_002, "text", "reply"),
		]
		const merged = mergeMessages(base, {})
		expect(merged.map((m) => m.text)).toEqual(["start", "follow-up", "reply"])
	})

	test("an unseen partial is appended at the tail, not sorted into the middle", () => {
		const base = [say(1_700_000_000_001, "task", "start"), say(1_700_000_000_002, "text", "done")]
		// The streaming row has a lower ts than the last row (wall-clock prompt) but
		// it is the row being written right now, so it belongs at the end.
		const merged = mergeMessages(base, { 5: say(1_700_000_000_001.5, "text", "streaming", { partial: true, seq: 9 }) })
		expect(merged.map((m) => m.text)).toEqual(["start", "done", "streaming"])
	})

	test("a partial for a row outside the held window is not appended after the newest row", () => {
		// The replica holds only the newest rows of a long conversation (seq 41+), while the
		// partial stream still carries rows from before the window — e.g. a turn that streamed
		// while the page was open before the window was re-anchored. Appending one would print
		// an old message after the newest answer.
		const base = [say(101, "text", "answer", { seq: 41 }), ask(102, "completion_result", "", { seq: 42 })]
		const merged = mergeMessages(base, { 12: say(12, "text", "old message", { partial: false, seq: 12 }) })
		expect(merged.map((m) => m.ts)).toEqual([101, 102])
	})

	test("a partial newer than everything held still streams at the tail", () => {
		const base = [say(101, "text", "answer", { seq: 41 })]
		const merged = mergeMessages(base, { 103: say(103, "text", "streaming", { partial: true, seq: 43 }) })
		expect(merged.map((m) => m.ts)).toEqual([101, 103])
	})
})

describe("mergeFetchedMessages (delta over the local transcript)", () => {
	test("upserts by ts and keeps the fresher seq", () => {
		const current = [say(1, "task", "hi", { seq: 2 }), say(2, "text", "old", { seq: 3 })]
		const merged = mergeFetchedMessages(current, [say(2, "text", "new", { seq: 4 }), say(3, "text", "tail", { seq: 5 })])
		expect(merged.map((m) => m.text)).toEqual(["hi", "new", "tail"])
	})

	test("an older copy of a row we already hold is ignored", () => {
		const current = [say(2, "text", "new", { seq: 9 })]
		expect(mergeFetchedMessages(current, [say(2, "text", "old", { seq: 4 })])[0].text).toBe("new")
	})

	test("a row from another epoch wins even with a lower seq (host restarted)", () => {
		// After a restart the seq counter starts again, so the new conversation's
		// copy of the same ts is fresher than ours despite the smaller seq.
		const current = [say(7, "text", "old process", { seq: 900, epoch: 3 })]
		const merged = mergeFetchedMessages(current, [say(7, "text", "new process", { seq: 4, epoch: 4 })])
		expect(merged[0].text).toBe("new process")
	})

	test("appends new rows in fetch order and never re-sorts the transcript", () => {
		// A delta carries the rows the host added, in host order. They go to the
		// end even when their ts is lower than a row already held (a wall-clock
		// prompt minted by an older host), so the replica keeps the host's order.
		const current = [say(1, "task", "start"), say(1_797_760_754_137, "user_feedback", "prompt")]
		const merged = mergeFetchedMessages(current, [say(2, "text", "answer"), say(3, "text", "tail")])
		expect(merged.map((m) => m.text)).toEqual(["start", "prompt", "answer", "tail"])
	})
})

describe("prependOlderMessages (scroll-up paging)", () => {
	test("puts an older page in front of the window in host order", () => {
		const current = [say(5, "text", "e"), say(6, "text", "f")]
		const next = prependOlderMessages(current, [say(3, "text", "c"), say(4, "text", "d")])
		expect(next.map((m) => m.text)).toEqual(["c", "d", "e", "f"])
	})

	test("skips rows already held, so a retried or overlapping page never duplicates", () => {
		const current = [say(4, "text", "d")]
		const next = prependOlderMessages(current, [say(2, "text", "b"), say(3, "text", "c"), say(4, "text", "d")])
		expect(next.map((m) => m.text)).toEqual(["b", "c", "d"])
	})

	test("an empty page leaves the transcript untouched", () => {
		const current = [say(1, "text", "a")]
		expect(prependOlderMessages(current, [])).toBe(current)
	})
})

describe("formatRelativeTime", () => {
	const now = Date.UTC(2026, 0, 10, 12, 0, 0)

	test("buckets seconds, minutes, hours and days", () => {
		expect(formatRelativeTime(now - 10_000, now)).toBe("just now")
		expect(formatRelativeTime(now - 60_000, now)).toBe("1 minute ago")
		expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5 minutes ago")
		expect(formatRelativeTime(now - 60 * 60_000, now)).toBe("1 hour ago")
		expect(formatRelativeTime(now - 3 * 60 * 60_000, now)).toBe("3 hours ago")
		expect(formatRelativeTime(now - 2 * 24 * 60 * 60_000, now)).toBe("2 days ago")
	})

	test("handles missing timestamps and clocks that run ahead", () => {
		expect(formatRelativeTime(undefined, now)).toBe("")
		expect(formatRelativeTime(0, now)).toBe("")
		expect(formatRelativeTime(now + 5_000, now)).toBe("just now")
	})
})

describe("queuedSummary", () => {
	const prompt = (delivery: "queue" | "steer"): QueuedPrompt => ({
		id: delivery,
		prompt: "follow up",
		delivery,
		attachmentCount: 0,
	})

	test("labels queued and steering prompts", () => {
		expect(queuedSummary([prompt("queue")])).toBe("Queued message")
		expect(queuedSummary([prompt("queue"), prompt("queue")])).toBe("2 queued messages")
		expect(queuedSummary([prompt("steer")])).toBe("Steering message")
		expect(queuedSummary([prompt("steer"), prompt("steer")])).toBe("2 steering messages")
		expect(queuedSummary([prompt("queue"), prompt("steer")])).toBe("1 queued, 1 steering")
	})
})

describe("attachmentCountLabel", () => {
	test("is undefined for none, singular for one and plural beyond", () => {
		expect(attachmentCountLabel(0)).toBeUndefined()
		expect(attachmentCountLabel(undefined)).toBeUndefined()
		expect(attachmentCountLabel(1)).toBe("1 attachment")
		expect(attachmentCountLabel(3)).toBe("3 attachments")
	})
})

describe("hasNothingShared", () => {
	test("is true only for an explicit empty openTasks list", () => {
		// An empty list is the host saying "nothing is shared with you".
		expect(hasNothingShared({ openTasks: [] } as ExtensionState)).toBe(true)
		expect(
			hasNothingShared({ openTasks: [{ focused: true, id: "t1", status: "idle", title: "Hi" }] } as ExtensionState),
		).toBe(false)
	})

	test("does not treat a host without the field as nothing shared", () => {
		// Hosts that predate the per-conversation switch never send openTasks.
		expect(hasNothingShared({} as ExtensionState)).toBe(false)
		expect(hasNothingShared(null)).toBe(false)
	})
})

describe("hasSharedFocusedConversation", () => {
	test("follows the currentTaskItem the bridge only forwards while shared", () => {
		// The bridge drops currentTaskItem for a focused conversation that is not
		// shared, and keeps it when it is.
		const shared = {
			currentTaskItem: { id: "t1", task: "Shared" },
			openTasks: [{ focused: true, id: "t1", remote: true, status: "running", title: "Shared" }],
		} as unknown as ExtensionState
		const otherTabShared = {
			openTasks: [{ focused: false, id: "t2", remote: true, status: "idle", title: "Other" }],
		} as unknown as ExtensionState
		expect(hasSharedFocusedConversation(shared)).toBe(true)
		expect(hasSharedFocusedConversation(otherTabShared)).toBe(false)
		expect(hasSharedFocusedConversation({ openTasks: [] } as ExtensionState)).toBe(false)
	})

	test("takes a host without the field at its word", () => {
		expect(hasSharedFocusedConversation({ currentTaskItem: { id: "t1" } } as unknown as ExtensionState)).toBe(true)
		expect(hasSharedFocusedConversation({} as ExtensionState)).toBe(true)
		expect(hasSharedFocusedConversation(null)).toBe(true)
	})
})

describe("parseAskQuestion", () => {
	test("decodes the JSON envelope the host stores for ask_question", () => {
		const text = JSON.stringify({
			question: "Which path should I take?",
			options: ["A", "B"],
			selected: "B",
		})
		expect(parseAskQuestion(text)).toEqual({
			question: "Which path should I take?",
			options: ["A", "B"],
			selected: "B",
		})
	})

	test("falls back to the raw text for legacy plain-text questions", () => {
		expect(parseAskQuestion("Should I continue?")).toEqual({ question: "Should I continue?", options: [] })
		expect(parseAskQuestion(undefined)).toEqual({ question: "", options: [] })
	})

	test("drops non-string and empty options", () => {
		const text = JSON.stringify({ question: "Q", options: ["A", "", 3, null, "B"] })
		expect(parseAskQuestion(text).options).toEqual(["A", "B"])
	})

	test("treats a JSON object without a question string as plain text", () => {
		expect(parseAskQuestion('{"options":["A"]}')).toEqual({ question: '{"options":["A"]}', options: [] })
	})
})

describe("formatCompactCount", () => {
	test("keeps small counts as-is", () => {
		expect(formatCompactCount(0)).toBe("0")
		expect(formatCompactCount(19)).toBe("19")
		expect(formatCompactCount(950)).toBe("950")
	})

	test("shortens thousands and millions with one decimal", () => {
		expect(formatCompactCount(1000)).toBe("1k")
		expect(formatCompactCount(3200)).toBe("3.2k")
		expect(formatCompactCount(1500000)).toBe("1.5M")
	})
})

describe("formatClockTime", () => {
	test("returns an empty string without a timestamp", () => {
		expect(formatClockTime(undefined)).toBe("")
		expect(formatClockTime(0)).toBe("")
		expect(formatClockTime(Number.NaN)).toBe("")
	})

	test("renders the wall-clock time of a timestamp", () => {
		const stamp = formatClockTime(Date.UTC(2026, 0, 2, 8, 53))
		expect(stamp).not.toBe("")
		expect(stamp).toMatch(/\d{1,2}:\d{2}/)
	})
})

describe("parsePlanModeResponse", () => {
	test("decodes the { response, options } envelope", () => {
		const text = JSON.stringify({ response: "Here is the plan", options: ["Yes, proceed", "No"] })
		expect(parsePlanModeResponse(text)).toEqual({
			response: "Here is the plan",
			options: ["Yes, proceed", "No"],
			selected: undefined,
		})
	})

	test("keeps legacy plain-text responses readable", () => {
		expect(parsePlanModeResponse("Plan text")).toEqual({ response: "Plan text", options: [] })
	})
})

describe("decideTranscriptCompleteness", () => {
	test("reports nothing while the rows held cover the host count", () => {
		const state = emptyCompleteness()
		// Holding MORE rows than the host counts is not a shortfall: the snapshot's
		// count can lag the page just fetched, and the old equality check raised
		// "showing 21640 of 21639 messages" on every frame.
		expect(decideTranscriptCompleteness(state, { epoch: 1, want: 21_639, have: 21_640, now: 0 })).toEqual({
			retry: false,
			incomplete: null,
		})
	})

	test("retries once with a full refetch before reporting a gap", () => {
		const state = emptyCompleteness()
		expect(decideTranscriptCompleteness(state, { epoch: 1, want: 10, have: 8, now: 1_000 })).toEqual({
			retry: true,
			incomplete: null,
		})
		// Same gap right after the retry: still silent until it settles.
		expect(decideTranscriptCompleteness(state, { epoch: 1, want: 10, have: 8, now: 2_000 })).toEqual({
			retry: false,
			incomplete: null,
		})
		expect(decideTranscriptCompleteness(state, { epoch: 1, want: 10, have: 8, now: 1_000 + TRANSCRIPT_SETTLE_MS })).toEqual({
			retry: false,
			incomplete: { have: 8, want: 10 },
		})
	})

	test("clears the banner and the retry once the transcript is whole", () => {
		const state = emptyCompleteness()
		decideTranscriptCompleteness(state, { epoch: 1, want: 10, have: 8, now: 0 })
		decideTranscriptCompleteness(state, { epoch: 1, want: 10, have: 8, now: 5_000 })
		expect(decideTranscriptCompleteness(state, { epoch: 1, want: 10, have: 10, now: 6_000 })).toEqual({
			retry: false,
			incomplete: null,
		})
		// A later, different gap gets its own retry.
		expect(decideTranscriptCompleteness(state, { epoch: 1, want: 12, have: 10, now: 7_000 }).retry).toBe(true)
	})
})

describe("formatElapsed", () => {
	test("formats seconds, minutes and hours", () => {
		expect(formatElapsed(0)).toBe("0s")
		expect(formatElapsed(45_400)).toBe("45s")
		expect(formatElapsed(265_000)).toBe("4m 25s")
		expect(formatElapsed(3_720_000)).toBe("1h 02m")
	})
})

describe("describeCommand", () => {
	test("derives a readable label instead of the raw command line", () => {
		expect(describeCommand("cd /repo && timeout 120 bunx biome lint --max-diagnostics=200 webview-ui")).toBe("Lint")
		expect(describeCommand("git commit -q -m 'msg'")).toBe("Commit")
		expect(describeCommand("FOO=bar ./node_modules/.bin/vitest run")).toBe("Run the tests")
		expect(describeCommand("")).toBe("")
	})

	test("keeps the operand when flags come before it", () => {
		expect(describeCommand("head -5 /tmp/vsix49.log")).toBe("Read /tmp/vsix49.log")
		expect(describeCommand("tail -3 /tmp/build.log")).toBe("Read /tmp/build.log")
		expect(describeCommand("sed -n '1,12p' /tmp/build.log")).toBe("Read /tmp/build.log")
		expect(describeCommand("ls -la")).toBe("List")
		// The row says what is being done, not the program that does it.
		expect(describeCommand("ls -l /xxxx/yyyy")).toBe("List /xxxx/yyyy")
	})

	test("labels a chain by its action, not by the tail that trims output", () => {
		expect(describeCommand("cd /repo && git push origin main 2>&1 | tail -6")).toBe("Push origin main")
		expect(describeCommand("env | grep -i -E 'vsce|ovsx' | sed 's/=.*/=<set>/'")).toBe("Search for vsce|ovsx")
		expect(describeCommand("sed 's/=.*/=<set>/'")).toBe("Rewrite")
		expect(describeCommand("python3 -c \"print('a | b')\"")).toBe("Run a python script")
		expect(describeCommand("cd /repo")).toBe("cd /repo")
	})

	test("reads a test run as the tests it runs, not as the runner", () => {
		expect(describeCommand("bun test src/remote")).toBe("Run the tests in src/remote")
		expect(describeCommand("bunx tsc --noEmit")).toBe("Type-check")
		expect(describeCommand("bunx biome format --write webview-ui")).toBe("Format")
		expect(describeCommand("git status --porcelain")).toBe("Check git status")
		expect(describeCommand("python3 /tmp/narr2.ts")).toBe("Run /tmp/narr2.ts")
	})

	test("counts the commands of a batch instead of naming only the last one", () => {
		const batch = [
			"cd /repo && git push origin main 2>&1 | tail -6",
			"cd /repo/apps/vscode && sed -n 1,40p scripts/publish-marketplace.mjs",
			"env | grep -i -E 'vsce|ovsx|marketplace' | sed 's/=.*/=<set>/'",
		].join(" && ")
		expect(describeCommand(batch)).toBe("Push origin main +2 more")
	})

	test("summarizes what the assistant said or thought before a command", () => {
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

	test("labels each command row with the narration that introduced it", () => {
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
})

describe("prunePartials", () => {
	test("drops a partial the transcript has already finalized", () => {
		const base = [say(2, "text", "final answer", { partial: false, seq: 9 })]
		const partials = { 2: say(2, "text", "streamed half", { partial: true, seq: 8 }) }
		expect(prunePartials(base, partials)).toEqual({})
	})

	test("keeps a partial that is newer than the row the transcript holds", () => {
		const base = [say(2, "text", "streamed half", { partial: true, seq: 8 })]
		const partials = { 2: say(2, "text", "streamed further", { partial: true, seq: 11 }) }
		expect(prunePartials(base, partials)).toEqual(partials)
	})

	test("drops a streamed row older than the newest stamped row", () => {
		const base = [say(1, "task", "hi", { seq: 4 }), say(3, "text", "later", { seq: 12 })]
		const partials = {
			2: say(2, "text", "abandoned stream", { partial: true, seq: 5 }),
			4: say(4, "text", "live stream", { partial: true, seq: 13 }),
		}
		expect(Object.keys(prunePartials(base, partials))).toEqual(["4"])
	})

	test("keeps a partial the transcript has not delivered yet", () => {
		const base = [say(1, "task", "hi", { seq: 4 })]
		const partials = { 2: say(2, "text", "streaming", { partial: true, seq: 5 }) }
		expect(prunePartials(base, partials)).toEqual(partials)
	})

	test("returns the same object when nothing is dropped", () => {
		// Callers hand this straight to setState: a fresh object on every chunk
		// would re-render the transcript for nothing.
		const base = [say(1, "task", "hi", { seq: 4 })]
		const partials = { 2: say(2, "text", "streaming", { partial: true, seq: 5 }) }
		expect(prunePartials(base, partials)).toBe(partials)
		expect(prunePartials(base, {})).toEqual({})
	})

	test("keeps an unstamped legacy partial the transcript does not carry", () => {
		const base = [say(1, "task", "hi")]
		const partials = { 2: say(2, "text", "streaming", { partial: true }) }
		expect(prunePartials(base, partials)).toEqual(partials)
	})
})
