import { describe, expect, it } from "bun:test"
import {
	classifyTransition,
	describeAsk,
	excerpt,
	type NotifierMessage,
	type NotifierSnapshot,
	RemoteNotifier,
	snapshotFromState,
} from "../notifier"

const ask = (ts: number, kind: string, text?: string): NotifierMessage => ({ ts, type: "ask", ask: kind, text })
const say = (ts: number, kind: string, text?: string): NotifierMessage => ({ ts, type: "say", say: kind, text })

const snapshot = (tail: NotifierMessage | undefined, extra: Partial<NotifierSnapshot> = {}): NotifierSnapshot => ({
	taskId: "task-1",
	taskTitle: "Fix the build",
	tail,
	...extra,
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("excerpt", () => {
	it("collapses whitespace and truncates with an ellipsis", () => {
		expect(excerpt("  hello\n\n world  ")).toBe("hello world")
		expect(excerpt("abcdefghij", 5)).toBe("abcd…")
		expect(excerpt(undefined)).toBe("")
	})
})

describe("describeAsk", () => {
	it("names the tool and file for an approval ask", () => {
		const result = describeAsk(ask(1, "tool", JSON.stringify({ tool: "editedExistingFile", path: "/repo/src/app.ts" })))
		expect(result.title).toBe("Approval needed")
		expect(result.body).toBe("Edit app.ts")
	})

	it("uses the command line for a command ask", () => {
		const result = describeAsk(ask(2, "command", "`npm test`\nOutput:"))
		expect(result.title).toBe("Approval needed")
		expect(result.body).toBe("npm test")
	})

	it("shows the question of an ask_question followup", () => {
		const result = describeAsk(ask(3, "followup", JSON.stringify({ question: "Ship it?", options: ["Yes", "No"] })))
		expect(result.title).toBe("Question for you")
		expect(result.body).toBe("Ship it?")
	})

	it("falls back to the raw text for a legacy plain-text question", () => {
		expect(describeAsk(ask(4, "followup", "Should I continue?")).body).toBe("Should I continue?")
	})
})

describe("classifyTransition", () => {
	it("fires when a completion result lands at the tail", () => {
		const event = classifyTransition(snapshot(say(1, "text", "working")), snapshot(say(2, "completion_result", "All done.")))
		expect(event?.kind).toBe("completed")
		expect(event?.key).toBe("completed:2")
		expect(event?.title).toBe("Finished: Fix the build")
		expect(event?.body).toBe("All done.")
	})

	it("does not fire twice for the same tail", () => {
		const next = snapshot(say(2, "completion_result", "All done."))
		expect(classifyTransition(next, next)).toBeNull()
	})

	it("fires for a pending ask when the host is not streaming", () => {
		const event = classifyTransition(
			snapshot(say(1, "text", "working"), { phase: "streaming" }),
			snapshot(ask(2, "tool", JSON.stringify({ tool: "readFile", path: "/repo/a.ts" })), { phase: "awaiting_approval" }),
		)
		expect(event?.kind).toBe("needs_input")
		expect(event?.title).toBe("Approval needed")
		expect(event?.body).toBe("Read a.ts")
	})

	it("ignores a trailing ask while the turn is still streaming", () => {
		expect(
			classifyTransition(
				snapshot(say(1, "text"), { phase: "streaming" }),
				snapshot(ask(2, "tool", "{}"), { phase: "streaming" }),
			),
		).toBeNull()
	})

	it("ignores plain text rows and the first message of a conversation", () => {
		expect(classifyTransition(snapshot(say(1, "text", "a")), snapshot(say(2, "text", "b")))).toBeNull()
		expect(classifyTransition(snapshot(undefined), snapshot(say(1, "text", "a")))).toBeNull()
	})
})

describe("snapshotFromState", () => {
	it("picks the last non-partial message and the task title", () => {
		const snap = snapshotFromState({
			currentTaskItem: { id: "t1", task: "Do the thing" },
			clineMessages: [
				say(1, "task", "Do the thing"),
				ask(2, "followup", '{"question":"Q"}'),
				{ ...say(3, "text", "partial"), partial: true },
			],
			turnState: { phase: "awaiting_followup" },
		})
		expect(snap.taskId).toBe("t1")
		expect(snap.taskTitle).toBe("Do the thing")
		expect(snap.phase).toBe("awaiting_followup")
		expect(snap.tail?.ts).toBe(2)
	})

	it("prefers the live transcript when the snapshot omitted it", () => {
		const snap = snapshotFromState({ currentTaskItem: { id: "t1" }, clineMessages: [] }, [
			say(1, "task", "Title from transcript"),
			say(2, "completion_result", "Done"),
		])
		expect(snap.tail?.ts).toBe(2)
		expect(snap.taskTitle).toBe("Title from transcript")
	})
})

describe("RemoteNotifier", () => {
	it("uses the first snapshot as a baseline", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(event.key)
			},
			debounceMs: 5,
		})
		notifier.observe(snapshot(ask(1, "followup", '{"question":"Q"}')))
		await wait(30)
		expect(sent).toEqual([])
		notifier.dispose()
	})

	it("sends a confirmed transition once", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(event.key)
			},
			debounceMs: 5,
		})
		notifier.observe(snapshot(say(1, "text", "working")))
		notifier.observe(snapshot(ask(2, "followup", '{"question":"Q"}'), { phase: "awaiting_followup" }))
		await wait(30)
		expect(sent).toEqual(["needs:2"])
		// Another push with the same tail must not repeat the notification.
		notifier.observe(snapshot(ask(2, "followup", '{"question":"Q"}'), { phase: "awaiting_followup" }))
		await wait(30)
		expect(sent).toEqual(["needs:2"])
		notifier.dispose()
	})

	it("drops an ask answered inside the debounce window", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(event.key)
			},
			debounceMs: 20,
		})
		notifier.observe(snapshot(say(1, "text", "working")))
		notifier.observe(snapshot(ask(2, "tool", "{}"), { phase: "awaiting_approval" }))
		// Auto-approved: the same row is rewritten as a say before the debounce elapses.
		notifier.observe(snapshot(say(2, "tool", "{}"), { phase: "streaming" }))
		await wait(60)
		expect(sent).toEqual([])
		notifier.dispose()
	})

	it("suppresses while a device is on screen", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(event.key)
			},
			isSuppressed: () => true,
			debounceMs: 5,
		})
		notifier.observe(snapshot(say(1, "text", "working")))
		notifier.observe(snapshot(say(2, "completion_result", "Done")))
		await wait(30)
		expect(sent).toEqual([])
		notifier.dispose()
	})

	it("tracks every conversation on its own key, so a background tab still notifies", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(`${event.taskId}:${event.key}`)
			},
			debounceMs: 5,
		})
		// Two open tabs: "a" is in the foreground, "b" runs in the background.
		notifier.observe(snapshot(say(1, "text", "working"), { taskId: "a" }))
		notifier.observe(snapshot(say(1, "text", "working"), { taskId: "b" }))
		// "a" moves on (no notification), then "b" finishes in the background.
		notifier.observe(snapshot(say(2, "text", "still working"), { taskId: "a" }))
		notifier.observe(snapshot(say(2, "completion_result", "Done"), { taskId: "b" }))
		await wait(30)
		expect(sent).toEqual(["b:completed:2"])
		notifier.dispose()
	})

	it("does not repeat a notification already sent for a conversation", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(`${event.taskId}:${event.key}`)
			},
			debounceMs: 5,
		})
		notifier.observe(snapshot(say(1, "text", "working"), { taskId: "a" }))
		notifier.observe(snapshot(say(2, "completion_result", "Done"), { taskId: "a" }))
		notifier.observe(snapshot(say(1, "text", "working"), { taskId: "b" }))
		notifier.observe(snapshot(say(2, "completion_result", "Done"), { taskId: "b" }))
		await wait(30)
		expect(sent).toEqual(["a:completed:2", "b:completed:2"])
		notifier.dispose()
	})

	it("forgets conversations that are no longer open", async () => {
		const sent: string[] = []
		const notifier = new RemoteNotifier({
			send: (event) => {
				sent.push(`${event.taskId}:${event.key}`)
			},
			debounceMs: 5,
		})
		notifier.observe(snapshot(say(1, "text", "working"), { taskId: "a" }))
		notifier.observe(snapshot(say(1, "text", "working"), { taskId: "b" }))
		notifier.prune(["a"])
		// "b" was closed: it is a fresh baseline again, not a transition.
		notifier.observe(snapshot(say(2, "completion_result", "Done"), { taskId: "b" }))
		await wait(30)
		expect(sent).toEqual([])
		notifier.dispose()
	})
})
