import { describe, expect, it } from "bun:test"
import { remoteConversationScope } from "../scope"

describe("remoteConversationScope", () => {
	it("treats conversation-addressed RPCs as scoped to the named task", () => {
		expect(remoteConversationScope("cline.TaskService", "focusTask", { value: "tab-2" })).toEqual({
			kind: "task",
			taskId: "tab-2",
		})
		expect(remoteConversationScope("cline.TaskService", "closeTask", { value: "tab-2" })).toEqual({
			kind: "task",
			taskId: "tab-2",
		})
		expect(remoteConversationScope("cline.TaskService", "showTaskWithId", { value: "task-9" })).toEqual({
			kind: "task",
			taskId: "task-9",
		})
		expect(remoteConversationScope("cline.StateService", "getTaskMessages", { taskId: "tab-2" })).toEqual({
			kind: "task",
			taskId: "tab-2",
		})
	})

	it("falls back to the focused conversation when no task id is given", () => {
		expect(remoteConversationScope("cline.StateService", "getTaskMessages", { taskId: "" })).toEqual({ kind: "focused" })
		expect(remoteConversationScope("cline.TaskService", "focusTask", {})).toEqual({ kind: "focused" })
	})

	it("scopes the RPCs that drive whichever conversation is focused", () => {
		for (const [service, method] of [
			["cline.TaskService", "askResponse"],
			["cline.TaskService", "cancelTask"],
			["cline.TaskService", "cancelQueuedPrompt"],
			["cline.TaskService", "clearTask"],
			["cline.TaskService", "editMessageAndRegenerate"],
			["cline.TaskService", "taskFeedback"],
			["cline.StateService", "togglePlanActModeProto"],
		]) {
			expect(remoteConversationScope(service, method, {})).toEqual({ kind: "focused" })
		}
	})

	it("marks newTask as creating a conversation that is shared from the start", () => {
		expect(remoteConversationScope("cline.TaskService", "newTask", { text: "hi" })).toEqual({ kind: "create" })
	})

	it("leaves host-level RPCs unscoped", () => {
		expect(remoteConversationScope("cline.StateService", "subscribeToState", {})).toEqual({ kind: "host" })
		expect(remoteConversationScope("cline.StateService", "getLatestState", {})).toEqual({ kind: "host" })
		// The partial-message stream is a host-wide broadcast; the bridge filters
		// it per conversation itself (see RemoteBridge.subscribeSharedPartials).
		expect(remoteConversationScope("cline.UiService", "subscribeToPartialMessage", {})).toEqual({ kind: "host" })
	})
})
