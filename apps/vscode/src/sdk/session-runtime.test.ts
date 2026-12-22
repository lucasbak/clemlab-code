import type { CoreSessionEvent } from "@cline/core"
import { describe, expect, it, vi } from "vitest"
import { MessageIdMinter } from "./message-id-minter"
import { MessageTranslatorState } from "./message-translator"
import { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { FocusedInteractionSink, FocusedMessageSink, type SessionRuntime } from "./session-runtime"
import { createTaskProxy } from "./task-proxy"
import { TurnStateTracker } from "./turn-state-tracker"

function makeRuntime(sessionId: string, minter: MessageIdMinter): SessionRuntime {
	const task = createTaskProxy(
		sessionId,
		async () => {},
		async () => {},
	)
	const translator = new MessageTranslatorState(
		minter,
		() => "anthropic",
		() => "act",
		() => undefined,
		() => "model",
	)
	const turnState = new TurnStateTracker(minter)
	const messages = new SdkMessageCoordinator({ getTask: () => task, getMinter: () => minter })
	const interactions = new SdkInteractionCoordinator({
		messages,
		getSessionId: () => sessionId,
		postStateToWebview: async () => {},
		getMinter: () => minter,
		setTurnPhase: (phase, anchorTs) => turnState.set(phase, anchorTs),
	})
	return { sessionId, task, translator, turnState, messages, interactions, remoteControlEnabled: false }
}

const statusEvent = (sessionId: string): CoreSessionEvent =>
	({ type: "status", payload: { sessionId, status: "running" } }) as unknown as CoreSessionEvent

describe("FocusedMessageSink", () => {
	it("writes to whichever session is focused, following focus changes", () => {
		const minter = new MessageIdMinter()
		const tabA = makeRuntime("tab-a", minter)
		const tabB = makeRuntime("tab-b", minter)
		let focused = tabA
		const sink = new FocusedMessageSink(() => focused)

		sink.appendAndEmit([{ ts: sink.nextTs(), type: "say", say: "text", text: "from a" }], statusEvent("tab-a"))
		focused = tabB
		sink.appendAndEmit([{ ts: sink.nextTs(), type: "say", say: "text", text: "from b" }], statusEvent("tab-b"))

		expect(tabA.task.messageStateHandler.getClineMessages().map((m) => m.text)).toEqual(["from a"])
		expect(tabB.task.messageStateHandler.getClineMessages().map((m) => m.text)).toEqual(["from b"])
	})

	it("is inert without a focused session", () => {
		const sink = new FocusedMessageSink(() => undefined)

		expect(() => sink.appendAndEmit([{ ts: 1, type: "say", say: "text", text: "dropped" }], statusEvent("x"))).not.toThrow()
		expect(sink.nextTs()).toBeGreaterThan(0)
		const messages = [{ ts: 1, type: "say" as const, say: "text" as const, text: "x" }]
		expect(sink.finalizeMessagesForSave(messages)).toBe(messages)
	})
})

describe("FocusedInteractionSink", () => {
	it("routes responses to the focused session's pending approval", async () => {
		const minter = new MessageIdMinter()
		const tabA = makeRuntime("tab-a", minter)
		const tabB = makeRuntime("tab-b", minter)
		let focused = tabA
		const sink = new FocusedInteractionSink(() => focused)

		const approval = tabA.interactions.handleRequestToolApproval({
			agentId: "agent",
			conversationId: "tab-a",
			iteration: 1,
			toolCallId: "call-1",
			toolName: "run_commands",
			input: { command: "ls" },
			policy: { enabled: true, autoApprove: false },
		})
		// The pending resolver is registered after the ask row is emitted, so let
		// the approval flow reach its await point before answering it.
		await new Promise((resolve) => setTimeout(resolve, 0))
		// The focused tab is the one that asked, so its response settles it.
		expect(sink.resolvePendingToolApproval(undefined, "yesButtonClicked")).toBe(true)
		await expect(approval).resolves.toEqual({ approved: true })

		// A background tab's ask is not answered by a response meant for the focused tab.
		focused = tabB
		expect(sink.resolvePendingToolApproval(undefined, "yesButtonClicked")).toBe(false)
		expect(sink.resolvePendingAskQuestion("hello")).toBe(false)
	})

	it("denies approvals when no session is focused", async () => {
		const sink = new FocusedInteractionSink(() => undefined)

		await expect(
			sink.handleRequestToolApproval({
				agentId: "agent",
				conversationId: "none",
				iteration: 1,
				toolCallId: "call-1",
				toolName: "run_commands",
				input: {},
				policy: { enabled: true, autoApprove: false },
			}),
		).resolves.toEqual({ approved: false, reason: "No active session to approve the tool call." })
		expect(sink.resolvePendingToolApproval(undefined, "yesButtonClicked")).toBe(false)
		expect(sink.resolvePendingAskQuestion("hello")).toBe(false)
		expect(() => sink.clearPending("nothing pending")).not.toThrow()
	})

	it("delegates mistake-limit handling to the focused session", async () => {
		const minter = new MessageIdMinter()
		const tabA = makeRuntime("tab-a", minter)
		const sink = new FocusedInteractionSink(() => tabA)

		const decision = await sink.handleConsecutiveMistakeLimitReached({
			iteration: 3,
			consecutiveMistakes: 3,
			maxConsecutiveMistakes: 3,
			reason: "api_error",
		})

		expect(decision).toEqual({ action: "stop", reason: "mistake_limit_reached: api_error at iteration 3" })
		expect(tabA.task.messageStateHandler.getClineMessages()).toHaveLength(1)
	})

	it("stops without a session when the mistake limit is reached", async () => {
		const sink = new FocusedInteractionSink(() => undefined)

		await expect(
			sink.handleConsecutiveMistakeLimitReached({
				iteration: 3,
				consecutiveMistakes: 3,
				maxConsecutiveMistakes: 3,
				reason: "api_error",
			}),
		).resolves.toEqual({ action: "stop", reason: "mistake_limit_reached: api_error" })
	})
})

describe("SessionRuntime isolation", () => {
	it("keeps transcripts, turn states and listeners per session", () => {
		const minter = new MessageIdMinter()
		const tabA = makeRuntime("tab-a", minter)
		const tabB = makeRuntime("tab-b", minter)
		const emit = vi.fn()
		tabA.messages.onSessionEvent(emit)

		tabA.messages.appendAndEmit([{ ts: tabA.messages.nextTs(), type: "say", say: "text", text: "a" }], statusEvent("tab-a"))
		tabB.messages.appendAndEmit([{ ts: tabB.messages.nextTs(), type: "say", say: "text", text: "b" }], statusEvent("tab-b"))
		tabA.turnState.set("completed")
		tabB.turnState.set("streaming")

		expect(tabA.task.messageStateHandler.getClineMessages().map((m) => m.text)).toEqual(["a"])
		expect(tabB.task.messageStateHandler.getClineMessages().map((m) => m.text)).toEqual(["b"])
		expect(tabA.turnState.currentPhase).toBe("completed")
		expect(tabB.turnState.currentPhase).toBe("streaming")
		// Each session's listener hears only its own session's messages.
		expect(emit).toHaveBeenCalledTimes(1)
		expect(emit.mock.calls[0][1]).toMatchObject({ payload: { sessionId: "tab-a" } })
		// Ids come from the shared minter, so rows never collide across tabs.
		expect(tabA.task.messageStateHandler.getClineMessages()[0].ts).not.toBe(
			tabB.task.messageStateHandler.getClineMessages()[0].ts,
		)
	})
})
