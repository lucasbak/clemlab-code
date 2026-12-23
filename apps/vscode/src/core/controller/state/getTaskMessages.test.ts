import type { ClineMessage } from "@shared/ExtensionMessage"
import { GetTaskMessagesRequest } from "@shared/proto/cline/state"
import { describe, expect, it } from "vitest"
import type { Controller } from "../index"
import { getTaskMessages } from "./getTaskMessages"

function makeMessage(ts: number, seq: number, text = `message ${ts}`): ClineMessage {
	return { ts, type: "say", say: "text", text, seq, epoch: 1 }
}

function makeController(messages: ClineMessage[], options: { taskId?: string; epoch?: number } = {}) {
	const controller = {
		task: options.taskId
			? {
					taskId: options.taskId,
					messageStateHandler: { getClineMessages: () => messages },
				}
			: undefined,
		currentMessageEpoch: options.epoch ?? 0,
	}
	return controller as unknown as Controller
}

describe("getTaskMessages", () => {
	it("returns the whole transcript for from_seq = 0", async () => {
		const messages = [makeMessage(1, 1), makeMessage(2, 2), makeMessage(3, 3)]
		const controller = makeController(messages, { taskId: "task-1", epoch: 4 })

		const response = await getTaskMessages(controller, GetTaskMessagesRequest.create({}))

		expect(response.epoch).toBe(4)
		expect(response.messageCount).toBe(3)
		expect(response.messages.map((m) => m.ts)).toEqual([1, 2, 3])
		expect(response.hasMore).toBe(false)
	})

	it("includes unstamped (legacy) messages when from_seq = 0", async () => {
		const messages: ClineMessage[] = [{ ts: 1, type: "say", say: "text", text: "legacy" }, makeMessage(2, 7)]
		const controller = makeController(messages, { taskId: "task-1" })

		const response = await getTaskMessages(controller, GetTaskMessagesRequest.create({ fromSeq: 0 }))

		expect(response.messages.map((m) => m.ts)).toEqual([1, 2])
	})

	it("returns only messages with seq > from_seq (delta sync)", async () => {
		const messages = [makeMessage(1, 1), makeMessage(2, 2), makeMessage(3, 3), makeMessage(4, 9)]
		const controller = makeController(messages, { taskId: "task-1", epoch: 2 })

		const response = await getTaskMessages(controller, GetTaskMessagesRequest.create({ fromSeq: 3 }))

		expect(response.messages.map((m) => m.ts)).toEqual([4])
		expect(response.messageCount).toBe(4)
		expect(response.hasMore).toBe(false)
	})

	it("pages through the transcript with limit + offset and reports has_more", async () => {
		const messages = Array.from({ length: 5 }, (_, i) => makeMessage(i + 1, i + 1))
		const controller = makeController(messages, { taskId: "task-1", epoch: 1 })

		const page1 = await getTaskMessages(controller, GetTaskMessagesRequest.create({ limit: 2, offset: 0 }))
		expect(page1.messages.map((m) => m.ts)).toEqual([1, 2])
		expect(page1.hasMore).toBe(true)

		const page2 = await getTaskMessages(controller, GetTaskMessagesRequest.create({ limit: 2, offset: 2 }))
		expect(page2.messages.map((m) => m.ts)).toEqual([3, 4])
		expect(page2.hasMore).toBe(true)

		const page3 = await getTaskMessages(controller, GetTaskMessagesRequest.create({ limit: 2, offset: 4 }))
		expect(page3.messages.map((m) => m.ts)).toEqual([5])
		expect(page3.hasMore).toBe(false)
	})

	it("pages a delta (from_seq) with offset while keeping the seq filter", async () => {
		const messages = [makeMessage(1, 1), makeMessage(2, 5), makeMessage(3, 6), makeMessage(4, 7)]
		const controller = makeController(messages, { taskId: "task-1" })

		const page1 = await getTaskMessages(controller, GetTaskMessagesRequest.create({ fromSeq: 4, limit: 1, offset: 0 }))
		expect(page1.messages.map((m) => m.ts)).toEqual([2])
		expect(page1.hasMore).toBe(true)

		const page2 = await getTaskMessages(controller, GetTaskMessagesRequest.create({ fromSeq: 4, limit: 1, offset: 1 }))
		expect(page2.messages.map((m) => m.ts)).toEqual([3])
		expect(page2.hasMore).toBe(true)
	})

	it("returns an empty result when no task is open", async () => {
		const controller = makeController([], {})

		const response = await getTaskMessages(controller, GetTaskMessagesRequest.create({}))

		expect(response.messages).toEqual([])
		expect(response.messageCount).toBe(0)
		expect(response.hasMore).toBe(false)
	})

	it("rejects a task_id that is not the open task", async () => {
		const controller = makeController([makeMessage(1, 1)], { taskId: "task-1" })

		await expect(getTaskMessages(controller, GetTaskMessagesRequest.create({ taskId: "other-task" }))).rejects.toThrow(
			/Task not loaded/,
		)
	})

	it("carries the replica seq/epoch stamps through the proto conversion", async () => {
		const controller = makeController([makeMessage(42, 17)], { taskId: "task-1", epoch: 9 })

		const response = await getTaskMessages(controller, GetTaskMessagesRequest.create({}))

		expect(response.messages[0].seq).toBe(17)
		expect(response.messages[0].epoch).toBe(1)
	})

	it("elides a long history row and leaves the live tail verbatim", async () => {
		const long = "x".repeat(30_000)
		// 250 rows: the first 50 are history, the last 200 are the live tail.
		const messages = Array.from({ length: 250 }, (_, i) => makeMessage(i + 1, i + 1, i === 0 ? long : `row ${i}`))
		const controller = makeController(messages, { taskId: "task-1", epoch: 1 })

		const history = await getTaskMessages(controller, GetTaskMessagesRequest.create({ offset: 0, limit: 1 }))
		expect(history.messages[0].text.length).toBeLessThan(long.length)
		expect(history.messages[0].text).toContain("elided from this page")

		// A row inside the live tail keeps its full text.
		const tailMessages = [makeMessage(1, 1, "short"), makeMessage(2, 2, long)]
		const tailController = makeController(tailMessages, { taskId: "task-1", epoch: 1 })
		const tail = await getTaskMessages(tailController, GetTaskMessagesRequest.create({ offset: 1, limit: 1 }))
		expect(tail.messages[0].text).toBe(long)
	})

	it("replaces history attachments with a placeholder but keeps images.length", async () => {
		const messages: ClineMessage[] = [
			{
				ts: 1,
				type: "say",
				say: "text",
				text: "shot",
				images: ["data:image/png;base64," + "A".repeat(100_000)],
				seq: 1,
				epoch: 1,
			},
			...Array.from({ length: 200 }, (_, i) => makeMessage(i + 2, i + 2)),
		]
		const controller = makeController(messages, { taskId: "task-1", epoch: 1 })

		const page = await getTaskMessages(controller, GetTaskMessagesRequest.create({ offset: 0, limit: 1 }))
		expect(page.messages[0].images).toHaveLength(1)
		expect(page.messages[0].images?.[0].length).toBeLessThan(1_000)
	})

	it("leaves a delta (from_seq > 0) verbatim even when the row sits in the history range", async () => {
		const long = "y".repeat(30_000)
		// 201 rows, so index 1 is history; the delta starts after seq 1 and includes it.
		const messages = [
			makeMessage(1, 1),
			makeMessage(2, 2, long),
			...Array.from({ length: 199 }, (_, i) => makeMessage(i + 3, i + 3)),
		]
		const controller = makeController(messages, { taskId: "task-1", epoch: 1 })

		const delta = await getTaskMessages(controller, GetTaskMessagesRequest.create({ fromSeq: 1, limit: 1, offset: 0 }))
		expect(delta.messages[0].ts).toBe(2)
		expect(delta.messages[0].text).toBe(long)
	})

	it("caps an oversized limit at the server maximum", async () => {
		const messages = Array.from({ length: 3 }, (_, i) => makeMessage(i + 1, i + 1))
		const controller = makeController(messages, { taskId: "task-1" })

		const response = await getTaskMessages(controller, GetTaskMessagesRequest.create({ limit: 99_999 }))

		expect(response.messages).toHaveLength(3)
		expect(response.hasMore).toBe(false)
	})
})
