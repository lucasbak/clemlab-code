import { describe, expect, it } from "bun:test"
import { redactSecretConfigKeys, sanitizeStateFrame } from "../state-frame"

function stateFrame(state: Record<string, unknown>, envelope: Record<string, unknown> = {}): any {
	return {
		request_id: "r1",
		message: {
			stateJson: JSON.stringify(state),
			messagesEpoch: 7,
			messageCount: 0,
			messagesOmitted: false,
			...envelope,
		},
	}
}

describe("redactSecretConfigKeys", () => {
	it("removes provider secrets but keeps model/provider settings", () => {
		const state: Record<string, unknown> = {
			apiConfiguration: {
				apiProvider: "openai-compatible",
				apiModelId: "local-assist",
				openAiApiKey: "sk-secret",
				clineApiKey: "cline-secret",
				openRouterApiKey: "or-secret",
				clineAccountId: "acct-123",
				awsAccessKey: "AKIA",
				awsSecretKey: "aws-secret",
				awsSessionToken: "session-token",
				sapAiCoreClientSecret: "sap-secret",
				mcpOAuthSecrets: '{"token":"x"}',
				"openai-codex-oauth-credentials": '{"access_token":"y"}',
				configuredApiKeys: { openai: "sk" },
				openAiModelId: "gpt-5",
			},
		}

		expect(redactSecretConfigKeys(state)).toBe(11)
		expect(state.apiConfiguration).toEqual({
			apiProvider: "openai-compatible",
			apiModelId: "local-assist",
			openAiModelId: "gpt-5",
		})
	})

	it("is a no-op when apiConfiguration is missing or not an object", () => {
		expect(redactSecretConfigKeys({})).toBe(0)
		expect(redactSecretConfigKeys({ apiConfiguration: null })).toBe(0)
		expect(redactSecretConfigKeys({ apiConfiguration: "nope" })).toBe(0)
		expect(redactSecretConfigKeys({ apiConfiguration: [] })).toBe(0)
	})
})

describe("sanitizeStateFrame", () => {
	it("strips the transcript and redacts secrets from a state frame", () => {
		const response = stateFrame({
			apiConfiguration: { apiModelId: "local-assist", openAiApiKey: "sk-secret" },
			clineMessages: [{ ts: 1, type: "say", say: "text", text: "hello" }],
		})

		const sanitized = sanitizeStateFrame(response)
		const message = sanitized.message as Record<string, any>
		const state = JSON.parse(message.stateJson)

		expect(message.messagesOmitted).toBe(true)
		expect(message.messageCount).toBe(1)
		expect(message.messagesEpoch).toBe(7)
		expect(state.clineMessages).toEqual([])
		expect(state.messagesOmitted).toBe(true)
		expect(state.messageCount).toBe(1)
		expect(state.apiConfiguration).toEqual({ apiModelId: "local-assist" })
		expect(message.stateJson).not.toContain("sk-secret")
	})

	it("returns the frame untouched when the transcript is omitted and nothing needs redacting", () => {
		const response = stateFrame(
			{ apiConfiguration: { apiModelId: "local-assist" }, messagesOmitted: true, messageCount: 42 },
			{ messagesOmitted: true, messageCount: 42 },
		)

		expect(sanitizeStateFrame(response)).toBe(response)
	})

	it("redacts secrets even when the host already omitted the transcript", () => {
		const response = stateFrame(
			{
				apiConfiguration: { apiModelId: "local-assist", clineApiKey: "cline-secret" },
				messagesOmitted: true,
				messageCount: 42,
			},
			{ messagesOmitted: true, messageCount: 42 },
		)

		const sanitized = sanitizeStateFrame(response)
		const message = sanitized.message as Record<string, any>
		const state = JSON.parse(message.stateJson)

		expect(message.stateJson).not.toContain("cline-secret")
		expect(state.apiConfiguration).toEqual({ apiModelId: "local-assist" })
		expect(message.messagesOmitted).toBe(true)
		expect(message.messageCount).toBe(42)
		expect(message.messagesEpoch).toBe(7)
	})

	it("adds envelope flags when the omission was only recorded inside stateJson", () => {
		const response = stateFrame({ apiConfiguration: {}, messagesOmitted: true, messageCount: 5 }, { messagesOmitted: false })

		const sanitized = sanitizeStateFrame(response)
		const message = sanitized.message as Record<string, any>

		expect(message.messagesOmitted).toBe(true)
		expect(message.messageCount).toBe(5)
		expect(message.messagesEpoch).toBe(7)
	})

	it("ignores frames that are not state frames", () => {
		const other = { request_id: "r2", message: { messages: [], hasMore: false } } as any
		expect(sanitizeStateFrame(other)).toBe(other)

		const malformed = { request_id: "r3", message: { stateJson: "{not json" } } as any
		expect(sanitizeStateFrame(malformed)).toBe(malformed)

		const noMessage = { request_id: "r4" } as any
		expect(sanitizeStateFrame(noMessage)).toBe(noMessage)
	})

	it("hides the task tabs that are not shared with remote devices", () => {
		const response = stateFrame(
			{
				openTasks: [
					{ id: "tab-a", title: "Shared one", status: "idle", focused: true, remote: true },
					{ id: "tab-b", title: "Private one", status: "idle", focused: false, remote: false },
				],
				messagesOmitted: true,
				messageCount: 3,
			},
			{ messagesOmitted: true, messageCount: 3 },
		)

		const sanitized = sanitizeStateFrame(response)
		const state = JSON.parse((sanitized.message as Record<string, any>).stateJson)

		expect(state.openTasks).toEqual([{ id: "tab-a", title: "Shared one", status: "idle", focused: true, remote: true }])
		expect((sanitized.message as Record<string, any>).stateJson).not.toContain("Private one")
	})

	it("forwards the frame untouched when every tab is shared", () => {
		const response = stateFrame(
			{
				openTasks: [{ id: "tab-a", title: "Shared one", status: "idle", focused: true, remote: true }],
				messagesOmitted: true,
				messageCount: 3,
			},
			{ messagesOmitted: true, messageCount: 3 },
		)

		expect(sanitizeStateFrame(response)).toBe(response)
	})

	it("keeps only the shared conversations in the task history", () => {
		const response = stateFrame(
			{
				openTasks: [
					{ id: "tab-a", title: "Shared one", status: "idle", focused: true, remote: true },
					{ id: "tab-b", title: "Private one", status: "idle", focused: false, remote: false },
				],
				taskHistory: [
					{ id: "tab-a", task: "Shared one", ts: 2 },
					{ id: "old-private", task: "Private from yesterday", ts: 1 },
				],
				messagesOmitted: true,
				messageCount: 3,
			},
			{ messagesOmitted: true, messageCount: 3 },
		)

		const sanitized = sanitizeStateFrame(response)
		const state = JSON.parse((sanitized.message as Record<string, any>).stateJson)

		expect(state.taskHistory).toEqual([{ id: "tab-a", task: "Shared one", ts: 2 }])
		expect((sanitized.message as Record<string, any>).stateJson).not.toContain("Private from yesterday")
	})

	it("hides the focused conversation's state while that conversation is not shared", () => {
		const response = stateFrame(
			{
				openTasks: [{ id: "tab-b", title: "Private one", status: "running", focused: true, remote: false }],
				currentTaskItem: { id: "tab-b", task: "Private one" },
				turnState: { phase: "streaming", seq: 4 },
				queuedPrompts: [{ id: "p1", prompt: "Private follow-up" }],
				subagentRuns: [{ id: "a1" }],
				mode: "act",
				messagesOmitted: true,
				messageCount: 3,
			},
			{ messagesOmitted: true, messageCount: 3 },
		)

		const sanitized = sanitizeStateFrame(response)
		const state = JSON.parse((sanitized.message as Record<string, any>).stateJson)

		expect(state.openTasks).toEqual([])
		expect(state.currentTaskItem).toBeUndefined()
		expect(state.turnState).toBeUndefined()
		expect(state.queuedPrompts).toBeUndefined()
		expect(state.subagentRuns).toBeUndefined()
		// Host-level settings stay: the remote UI needs the mode and model.
		expect(state.mode).toBe("act")
		expect((sanitized.message as Record<string, any>).stateJson).not.toContain("Private")
	})

	it("keeps the focused conversation's state when that conversation is shared", () => {
		const response = stateFrame(
			{
				openTasks: [
					{ id: "tab-a", title: "Shared one", status: "running", focused: true, remote: true },
					{ id: "tab-b", title: "Private one", status: "idle", focused: false, remote: false },
				],
				currentTaskItem: { id: "tab-a", task: "Shared one" },
				turnState: { phase: "streaming" },
				messagesOmitted: true,
				messageCount: 3,
			},
			{ messagesOmitted: true, messageCount: 3 },
		)

		const state = JSON.parse((sanitizeStateFrame(response).message as Record<string, any>).stateJson)

		expect(state.openTasks).toEqual([{ id: "tab-a", title: "Shared one", status: "running", focused: true, remote: true }])
		expect(state.currentTaskItem).toEqual({ id: "tab-a", task: "Shared one" })
		expect(state.turnState).toEqual({ phase: "streaming" })
	})

	it("reports no transcript count while the focused conversation is not shared", () => {
		const response = stateFrame(
			{
				openTasks: [{ id: "tab-b", title: "Private one", status: "running", focused: true, remote: false }],
				currentTaskItem: { id: "tab-b", task: "Private one" },
				messagesOmitted: true,
				messageCount: 42,
			},
			{ messagesOmitted: true, messageCount: 42 },
		)

		const sanitized = sanitizeStateFrame(response)
		const message = sanitized.message as Record<string, any>
		const state = JSON.parse(message.stateJson)

		// Even the length of an unshared transcript is its own: a count here would
		// also make the remote UI ask for a transcript it may not read.
		expect(message.messageCount).toBe(0)
		expect(state.messageCount).toBe(0)
		expect(state.messagesOmitted).toBe(true)
	})

	it("keeps the transcript count when the focused conversation is shared", () => {
		const response = stateFrame(
			{
				openTasks: [{ id: "tab-a", title: "Shared one", status: "running", focused: true, remote: true }],
				currentTaskItem: { id: "tab-a", task: "Shared one" },
				messagesOmitted: true,
				messageCount: 42,
			},
			{ messagesOmitted: true, messageCount: 42 },
		)

		expect((sanitizeStateFrame(response).message as Record<string, any>).messageCount).toBe(42)
	})

	it("leaves a host without openTasks alone", () => {
		const response = stateFrame(
			{
				currentTaskItem: { id: "t1", task: "Legacy host task" },
				taskHistory: [{ id: "t1", task: "Legacy host task", ts: 1 }],
				messagesOmitted: true,
				messageCount: 3,
			},
			{ messagesOmitted: true, messageCount: 3 },
		)

		expect(sanitizeStateFrame(response)).toBe(response)
	})
})
