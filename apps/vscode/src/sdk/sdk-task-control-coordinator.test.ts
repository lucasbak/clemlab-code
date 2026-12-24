import type { ClineMessage } from "@shared/ExtensionMessage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { SdkTaskControlCoordinator, type SdkTaskControlCoordinatorOptions } from "./sdk-task-control-coordinator"
import { createTaskProxy } from "./task-proxy"

vi.mock("@/shared/services/Logger", () => ({
	Logger: {
		debug: vi.fn(),
		error: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
	},
}))

describe("SdkTaskControlCoordinator", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("cancels the active session and emits a resume task ask", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		await coordinator.cancelTask()

		expect(options.interactions.clearPending).toHaveBeenCalledWith("Task cancelled")
		expect(activeSession.sdkHost.abort).toHaveBeenCalledWith("session-123")
		expect(options.sessions.setRunning).toHaveBeenCalledWith(false)
		expect(options.messages.appendAndEmit).toHaveBeenCalledWith(
			[expect.objectContaining({ type: "ask", ask: "resume_task" })],
			{ type: "status", payload: { sessionId: "session-123", status: "cancelled" } },
		)
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("settles a question on cancel even while its state post is still in flight", async () => {
		const pendingTask = createTaskProxy("session-123", vi.fn(), vi.fn())
		let releaseQuestionPost!: () => void
		const questionPost = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					releaseQuestionPost = resolve
				}),
		)
		const interactions = new SdkInteractionCoordinator({
			messages: new SdkMessageCoordinator({ getTask: () => pendingTask }),
			getSessionId: () => pendingTask.taskId,
			postStateToWebview: questionPost,
		})
		const { options } = makeCoordinator({ activeSession: makeActiveSession() })
		const coordinator = new SdkTaskControlCoordinator({ ...options, interactions })
		const questionPromise = interactions.handleAskQuestion("Which option?", ["A", "B"], undefined)
		await vi.waitFor(() => expect(questionPost).toHaveBeenCalledOnce())

		await coordinator.cancelTask()

		await expect(questionPromise).resolves.toBe("")
		releaseQuestionPost()
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(interactions.resolvePendingAskQuestion("input after cancel")).toBe(false)
	})

	it("cancels a running Cline task when the user signs out", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		await coordinator.cancelClineTaskOnSignOut(true)

		expect(activeSession.sdkHost.abort).toHaveBeenCalledWith("session-123")
		expect(options.sessions.setRunning).toHaveBeenCalledWith(false)
	})

	it("does not cancel a non-Cline task when the user signs out", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		await coordinator.cancelClineTaskOnSignOut(false)

		expect(activeSession.sdkHost.abort).not.toHaveBeenCalled()
		expect(options.sessions.setRunning).not.toHaveBeenCalled()
	})

	it("raises the cancel fence BEFORE aborting the session (so stragglers are fenced)", async () => {
		const activeSession = makeActiveSession()
		const { coordinator, options } = makeCoordinator({ activeSession })

		const order: string[] = []
		;(options.raiseCancelFence as ReturnType<typeof vi.fn>).mockImplementation(() => order.push("fence"))
		;(activeSession.sdkHost.abort as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			order.push("abort")
		})

		await coordinator.cancelTask()

		expect(options.raiseCancelFence).toHaveBeenCalledOnce()
		expect(order).toEqual(["fence", "abort"])
	})

	it("clears the task view without ending the session behind it", async () => {
		const activeSession = makeActiveSession()
		const task = makeTask("task-1", [{ ts: 1, type: "say", say: "text", text: "hi", partial: true }])
		const { coordinator, options, state } = makeCoordinator({ activeSession, task })

		await coordinator.clearTask()

		expect(options.interactions.clearPending).toHaveBeenCalledWith("Task cleared")
		expect(options.rebuilds.runTaskTransition).toHaveBeenCalledOnce()
		// Clearing the view is not ending the conversation: a live session keeps
		// running as a background tab and is ended only by cancel or a tab close.
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		expect(options.messages.finalizeMessagesForSave).not.toHaveBeenCalled()
		expect(options.messages.cancelPendingSave).toHaveBeenCalledOnce()
		expect(task.messageStateHandler.clear).toHaveBeenCalledOnce()
		expect(state.task).toBeUndefined()
		expect(options.resetMessageTranslator).toHaveBeenCalledOnce()
	})

	it("keeps a live conversation running when the view is cleared for a new task", async () => {
		const task = makeTask("task-1", [{ ts: 1, type: "say", say: "text", text: "hi", partial: true }])
		const { coordinator, options, state } = makeCoordinator({
			activeSession: makeActiveSession(),
			task,
			liveSessions: ["task-1"],
		})

		await coordinator.clearTask()

		// The conversation stays as a background tab: its approval stays answerable,
		// its transcript stays in memory, its settings overlay and streaming state
		// stay its own. Only the view is cleared.
		expect(state.task).toBeUndefined()
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		expect(options.interactions.clearPending).not.toHaveBeenCalled()
		expect(task.messageStateHandler.clear).not.toHaveBeenCalled()
		expect(options.clearTaskSettings).not.toHaveBeenCalled()
		expect(options.resetMessageTranslator).not.toHaveBeenCalled()
	})

	it("waits for the task-transition boundary before clearing the view", async () => {
		let releaseRebuild: () => void = () => {}
		const { coordinator, options } = makeCoordinator({ activeSession: makeActiveSession() })
		options.rebuilds.runTaskTransition.mockImplementationOnce(
			(operation: () => Promise<void>) =>
				new Promise<void>((resolve) => {
					releaseRebuild = () => {
						void operation().then(resolve)
					}
				}),
		)

		const clear = coordinator.clearTask()
		await Promise.resolve()

		expect(options.setTask).not.toHaveBeenCalled()

		releaseRebuild()
		await clear

		expect(options.setTask).toHaveBeenCalledWith(undefined)
	})

	it("does not clear the view when a task selection supersedes clearTask during the rebuild wait", async () => {
		let releaseRebuild: () => void = () => {}
		const task = makeTask("task-1")
		const { coordinator, options } = makeCoordinator({ activeSession: makeActiveSession(), task })
		options.rebuilds.runTaskTransition.mockImplementationOnce(
			(operation: () => Promise<void>) =>
				new Promise<void>((resolve) => {
					releaseRebuild = () => {
						void operation().then(resolve)
					}
				}),
		)

		const clear = coordinator.clearTask()
		// A newer selection claims the view generation before the clear can run.
		void coordinator.showTaskWithId("missing-task")
		releaseRebuild()
		await clear

		expect(options.setTask).not.toHaveBeenCalledWith(undefined)
	})

	it("drops the task-scoped settings overlay when the task is cleared (#13260)", async () => {
		// autoApprovalSettings written via setTaskSettings while a task is open
		// shadow global settings in getGlobalSettingsKey(). If the overlay
		// survives "New Task", later global updates are accepted but never
		// reach the webview (the stale overlay version wins), freezing the
		// auto-approve checkboxes.
		const { coordinator, options } = makeCoordinator({
			activeSession: makeActiveSession(),
			task: makeTask("task-1"),
		})

		await coordinator.clearTask()

		expect(options.clearTaskSettings).toHaveBeenCalledOnce()
	})

	it("drops the outgoing task's settings overlay when switching to another task", async () => {
		const { coordinator, options } = makeCoordinator({
			activeSession: makeActiveSession(),
			task: makeTask("old-task"),
			hasHistoryItem: true,
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "hello" }],
			sessionStatus: "completed",
		})

		await coordinator.showTaskWithId("task-1")

		expect(options.rebuilds.runTaskTransition).toHaveBeenCalledOnce()
		expect(options.clearTaskSettings).toHaveBeenCalledOnce()
		// The overlay must be gone before the new proxy is installed.
		expect(options.clearTaskSettings.mock.invocationCallOrder[0]).toBeLessThan(options.setTask.mock.invocationCallOrder[0])
	})

	it("shows a task by creating a proxy and loading its messages without a resume ask", async () => {
		const existingTask = makeTask("old-task")
		const activeSession = makeActiveSession()
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		]
		const { coordinator, options, state } = makeCoordinator({
			activeSession,
			task: existingTask,
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
			sessionStatus: "completed",
		})

		await coordinator.showTaskWithId("task-1")

		expect(options.taskHistory.findHistoryItem).toHaveBeenCalledWith("task-1")
		// Nothing is ended: a conversation that is not live has no session to stop,
		// and a live one keeps running as a background tab.
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		expect(existingTask.messageStateHandler.clear).toHaveBeenCalledOnce()
		expect(options.resetMessageTranslator).toHaveBeenCalledOnce()
		expect(state.task?.taskId).toBe("task-1")
		expect(options.taskHistory.getClineMessages).toHaveBeenCalledWith("task-1")
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual([
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		])
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("leaves a live conversation running when another conversation is opened from history", async () => {
		const existingTask = makeTask("old-task", [{ ts: 1, type: "say", say: "text", text: "still going", partial: true }])
		const { coordinator, options, state } = makeCoordinator({
			activeSession: makeActiveSession(),
			task: existingTask,
			hasHistoryItem: true,
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "hello" }],
			sessionStatus: "completed",
			liveSessions: ["old-task"],
		})

		await coordinator.showTaskWithId("task-1")

		// The outgoing conversation is now a background tab: its pending approval,
		// transcript, settings overlay and streaming state all survive the move.
		expect(state.task?.taskId).toBe("task-1")
		expect(options.sessions.endActiveSession).not.toHaveBeenCalled()
		expect(options.interactions.clearPending).not.toHaveBeenCalled()
		expect(existingTask.messageStateHandler.clear).not.toHaveBeenCalled()
		expect(options.clearTaskSettings).not.toHaveBeenCalled()
		expect(options.resetMessageTranslator).not.toHaveBeenCalled()
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})

	it("clears a pending approval when switching tasks so the new task input is not consumed", async () => {
		const pendingTask = createTaskProxy("old-task", vi.fn(), vi.fn())
		const interactions = new SdkInteractionCoordinator({
			messages: new SdkMessageCoordinator({ getTask: () => pendingTask }),
			getSessionId: () => pendingTask.taskId,
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		})
		const { options } = makeCoordinator({
			activeSession: makeActiveSession(),
			hasHistoryItem: true,
			clineMessages: [],
		})
		const coordinator = new SdkTaskControlCoordinator({ ...options, interactions })
		const approvalPromise = interactions.handleRequestToolApproval({
			agentId: "agent",
			conversationId: "conversation",
			iteration: 1,
			toolCallId: "tool-call",
			toolName: "read_files",
			input: {},
			policy: { autoApprove: false },
		})
		await vi.waitFor(() => expect(pendingTask.messageStateHandler.getClineMessages()).toHaveLength(1))

		await coordinator.showTaskWithId("new-task")

		await expect(approvalPromise).resolves.toEqual({ approved: false, reason: "Task switched" })
		expect(interactions.resolvePendingToolApproval("next task input", "noButtonClicked")).toBe(false)
	})

	it("settles a pending question when switching tasks so the outgoing run can unwind", async () => {
		const pendingTask = createTaskProxy("old-task", vi.fn(), vi.fn())
		const interactions = new SdkInteractionCoordinator({
			messages: new SdkMessageCoordinator({ getTask: () => pendingTask }),
			getSessionId: () => pendingTask.taskId,
			postStateToWebview: vi.fn().mockResolvedValue(undefined),
		})
		const { options } = makeCoordinator({
			activeSession: makeActiveSession(),
			hasHistoryItem: true,
			clineMessages: [],
		})
		const coordinator = new SdkTaskControlCoordinator({ ...options, interactions })
		const questionPromise = interactions.handleAskQuestion("Which option?", ["A", "B"], {})
		await vi.waitFor(() => expect(pendingTask.messageStateHandler.getClineMessages()).toHaveLength(1))

		await coordinator.showTaskWithId("new-task")

		await expect(questionPromise).resolves.toBe("")
		expect(interactions.resolvePendingAskQuestion("late answer")).toBe(false)
	})

	it("shows a legacy task with a warning and no resume ask", async () => {
		const legacyMessages: ClineMessage[] = [{ ts: 1, type: "say", say: "task", text: "legacy task" }]
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: legacyMessages,
			isLegacyTask: true,
		})

		await coordinator.showTaskWithId("legacy-task")

		expect(options.taskHistory.isLegacyTask).toHaveBeenCalledWith("legacy-task")
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual([
			{ ts: 1, type: "say", say: "task", text: "legacy task" },
			expect.objectContaining({
				type: "say",
				say: "text",
				text: expect.stringContaining("legacy task"),
			}),
		])
		expect(options.setTurnPhase).toHaveBeenCalledWith("idle")
	})

	it("does not show a task that is missing from history", async () => {
		const { coordinator, options } = makeCoordinator({ hasHistoryItem: false })

		await coordinator.showTaskWithId("missing-task")

		expect(options.setTask).not.toHaveBeenCalled()
		expect(options.taskHistory.getClineMessages).not.toHaveBeenCalled()
		expect(options.setTurnPhase).not.toHaveBeenCalled()
	})

	it("reopens an interrupted (cancelled) task as an idle chat, with no resume ask", async () => {
		// History rendering appends a synthetic trailing ask:"completion_result"
		// to every reopened conversation, so the persisted session status — not
		// the message tail — must decide the resume affordance.
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		]
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
			sessionStatus: "cancelled",
		})

		await coordinator.showTaskWithId("task-1")

		// Sending a prompt is enough to continue: the composer is live and the host
		// rebuilds the session from history, so no Resume Task click is required.
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual(sdkClineMessages)
		expect(options.setTurnPhase).toHaveBeenCalledWith("idle")
	})

	it("reopens a settled conversation whose session died without an outcome as an idle chat", async () => {
		// Extension-host reload: the session record keeps its non-terminal status
		// ("running") and the process dies without recording an outcome. A
		// conversation that was not mid-turn must reopen as a normal chat — the
		// next message rebuilds the session from history — instead of forcing a
		// Resume Task click before the user can type.
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "say", say: "text", text: "answer" },
		]
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
			sessionStatus: "running",
		})

		await coordinator.showTaskWithId("task-1")

		expect(state.task?.messageStateHandler.getClineMessages()).toEqual(sdkClineMessages)
		expect(options.setTurnPhase).toHaveBeenCalledWith("idle")
	})

	it("reopens a conversation whose session died mid-turn as an idle chat, with no resume ask", async () => {
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "say", say: "text", text: "half an answer" },
		]
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
			sessionStatus: "running",
		})

		await coordinator.showTaskWithId("task-1")

		// An interrupted turn is not a locked conversation: typing continues it, and
		// the host rebuilds the session from history (mid-turn or not).
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual(sdkClineMessages)
		expect(options.setTurnPhase).toHaveBeenCalledWith("idle")
	})

	it("reopens a failed task as an idle chat", async () => {
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "say", say: "text", text: "partial answer" },
		]
		const { coordinator, options } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
			sessionStatus: "failed",
		})

		await coordinator.showTaskWithId("task-1")

		expect(options.setTurnPhase).toHaveBeenCalledWith("idle")
	})

	it("sets the turn phase to completed when showing a completed task", async () => {
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		]
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
			sessionStatus: "completed",
		})

		await coordinator.showTaskWithId("task-1")

		// A completed conversation keeps the normal completed footer (no synthetic
		// resume_completed_task ask), and its next prompt continues the conversation.
		expect(state.task?.messageStateHandler.getClineMessages()).toEqual(sdkClineMessages)
		expect(options.setTurnPhase).toHaveBeenCalledWith("completed", expect.any(Number))
	})

	it("sets the turn phase to idle when showing a task with no messages", async () => {
		const { coordinator, options } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: [],
		})

		await coordinator.showTaskWithId("task-1")

		expect(options.setTurnPhase).toHaveBeenCalledWith("idle")
	})

	it("keeps the newest selection when an older open's history lookup resolves last", async () => {
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "hello" }],
			sessionStatus: "cancelled",
		})

		// Task A's preflight history lookup stalls. The view generation must be
		// allocated BEFORE this await: when the lookup used to live in
		// SdkController ahead of the coordinator, a stalled lookup re-entered
		// with a NEWER generation than a later selection and replaced it.
		let resolveLookup: ((item: unknown) => void) | undefined
		options.taskHistory.findHistoryItem.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveLookup = resolve
				}),
		)

		const staleOpen = coordinator.showTaskWithId("task-old")

		// Task B is selected afterwards and loads successfully.
		await coordinator.showTaskWithId("task-new")
		expect(state.task?.taskId).toBe("task-new")
		const setTaskCalls = options.setTask.mock.calls.length

		// Task A's lookup finally resolves. It must neither replace the selection
		// nor install anything over it.
		resolveLookup?.({ id: "task-old", ts: 1, task: "old", tokensIn: 0, tokensOut: 0, totalCost: 0 })
		const staleResult = await staleOpen

		expect(staleResult).toBeDefined()
		expect(state.task?.taskId).toBe("task-new")
		expect(options.setTask.mock.calls.length).toBe(setTaskCalls)
	})

	it("abandons a superseded showTaskWithId so the newest selection wins", async () => {
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "hello" }],
			sessionStatus: "cancelled",
		})

		// Park the FIRST open on its message read so a second open can start
		// and finish while the first is still in flight.
		let resolveFirstRead: ((messages: ClineMessage[]) => void) | undefined
		options.taskHistory.getClineMessages.mockImplementationOnce(
			() =>
				new Promise<ClineMessage[]>((resolve) => {
					resolveFirstRead = resolve
				}),
		)

		const firstOpen = coordinator.showTaskWithId("task-old")
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(resolveFirstRead).toBeDefined()

		await coordinator.showTaskWithId("task-new")
		expect(state.task?.taskId).toBe("task-new")
		const phaseCallsAfterSecondOpen = options.setTurnPhase.mock.calls.length

		resolveFirstRead?.([{ ts: 1, type: "say", say: "task", text: "stale" }])
		await firstOpen

		// The stale open must not replace the newer selection or its turn phase.
		expect(state.task?.taskId).toBe("task-new")
		expect(state.task?.messageStateHandler.getClineMessages().length).toBeGreaterThan(0)
		expect(options.setTurnPhase.mock.calls.length).toBe(phaseCallsAfterSecondOpen)
	})

	it("abandons a superseded showTaskWithId when the user clears the task", async () => {
		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: [{ ts: 1, type: "say", say: "task", text: "hello" }],
			sessionStatus: "cancelled",
		})

		let resolveRead: ((messages: ClineMessage[]) => void) | undefined
		options.taskHistory.getClineMessages.mockImplementationOnce(
			() =>
				new Promise<ClineMessage[]>((resolve) => {
					resolveRead = resolve
				}),
		)

		const open = coordinator.showTaskWithId("task-old")
		await new Promise((resolve) => setTimeout(resolve, 0))

		await coordinator.clearTask()
		resolveRead?.([{ ts: 1, type: "say", say: "task", text: "stale" }])
		await open

		expect(state.task).toBeUndefined()
	})

	it("does not install the new task proxy until its messages are loaded", async () => {
		const sdkClineMessages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "task", text: "hello" },
			{ ts: 2, type: "ask", ask: "completion_result", text: "" },
		]

		let resolveGetClineMessages: ((messages: ClineMessage[]) => void) | undefined
		const getClineMessagesDeferred = new Promise<ClineMessage[]>((resolve) => {
			resolveGetClineMessages = resolve
		})

		const { coordinator, options, state } = makeCoordinator({
			hasHistoryItem: true,
			clineMessages: sdkClineMessages,
		})
		options.taskHistory.getClineMessages.mockReturnValueOnce(getClineMessagesDeferred)

		let setTaskHadMessages: boolean | undefined
		options.setTask.mockImplementation((task: any) => {
			setTaskHadMessages = (task?.messageStateHandler?.getClineMessages?.() ?? []).length > 0
			state.task = task
		})

		const inFlight = coordinator.showTaskWithId("task-1")

		// While getClineMessages is still pending, the new task proxy must not be
		// installed — otherwise concurrent postStateToWebview() callers would see
		// currentTaskItem.id with an empty messageStateHandler.
		await Promise.resolve()
		await Promise.resolve()
		expect(options.setTask).not.toHaveBeenCalled()
		expect(state.task).toBeUndefined()

		resolveGetClineMessages?.(sdkClineMessages)
		await inFlight

		expect(options.setTask).toHaveBeenCalledTimes(1)
		expect(setTaskHadMessages).toBe(true)
		expect(state.task?.taskId).toBe("task-1")
		expect(options.postStateToWebview).toHaveBeenCalledOnce()
	})
})

function makeCoordinator(input: Partial<MakeCoordinatorInput> = {}) {
	const state: { task?: ReturnType<typeof makeTask> } = {
		task: input.task,
	}
	const options = {
		sessions: {
			getActiveSession: vi.fn(() => input.activeSession),
			getSession: vi.fn((sessionId: string) => (input.liveSessions?.includes(sessionId) ? { sessionId } : undefined)),
			endActiveSession: vi.fn().mockResolvedValue(input.activeSession),
			setRunning: vi.fn(),
		},
		interactions: {
			clearPending: vi.fn(),
		},
		messages: {
			appendAndEmit: vi.fn(),
			appendMessages: vi.fn(),
			cancelPendingSave: vi.fn(),
			finalizeMessagesForSave: vi.fn((messages: ClineMessage[]) =>
				messages.map((message) => {
					if (!message.partial) {
						return message
					}
					const { partial: _partial, ...rest } = message
					return { ...rest, text: "final" }
				}),
			),
		},
		taskHistory: {
			getClineMessages: vi.fn().mockResolvedValue(input.clineMessages ?? []),
			getSessionStatus: vi.fn().mockResolvedValue(input.sessionStatus),
			isLegacyTask: vi.fn().mockResolvedValue(input.isLegacyTask ?? false),
			findHistoryItem: vi.fn(() =>
				input.hasHistoryItem === false
					? undefined
					: {
							id: "task-1",
							ts: 1,
							task: "hello",
							tokensIn: 0,
							tokensOut: 0,
							totalCost: 0,
						},
			),
		},
		getTask: vi.fn(() => state.task),
		setTask: vi.fn((task) => {
			state.task = task as ReturnType<typeof makeTask> | undefined
		}),
		onAskResponse: vi.fn().mockResolvedValue(undefined),
		resetMessageTranslator: vi.fn(),
		raiseCancelFence: vi.fn(),
		setTurnPhase: vi.fn(),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		clearTaskSettings: vi.fn().mockResolvedValue(undefined),
		rebuilds: {
			runTaskTransition: vi.fn(async (operation: () => Promise<unknown>) => operation()),
		},
	} as unknown as SdkTaskControlCoordinatorOptions & {
		sessions: SdkTaskControlCoordinatorOptions["sessions"] & {
			getActiveSession: ReturnType<typeof vi.fn>
			getSession: ReturnType<typeof vi.fn>
			endActiveSession: ReturnType<typeof vi.fn>
			setRunning: ReturnType<typeof vi.fn>
		}
		interactions: SdkTaskControlCoordinatorOptions["interactions"] & { clearPending: ReturnType<typeof vi.fn> }
		messages: SdkTaskControlCoordinatorOptions["messages"] & {
			appendAndEmit: ReturnType<typeof vi.fn>
			appendMessages: ReturnType<typeof vi.fn>
			cancelPendingSave: ReturnType<typeof vi.fn>
			finalizeMessagesForSave: ReturnType<typeof vi.fn>
		}
		taskHistory: SdkTaskControlCoordinatorOptions["taskHistory"] & {
			findHistoryItem: ReturnType<typeof vi.fn>
			getClineMessages: ReturnType<typeof vi.fn>
			getSessionStatus: ReturnType<typeof vi.fn>
			isLegacyTask: ReturnType<typeof vi.fn>
		}
		getTask: ReturnType<typeof vi.fn>
		setTask: ReturnType<typeof vi.fn>
		resetMessageTranslator: ReturnType<typeof vi.fn>
		setTurnPhase: ReturnType<typeof vi.fn>
		postStateToWebview: ReturnType<typeof vi.fn>
		clearTaskSettings: ReturnType<typeof vi.fn>
		rebuilds: { runTaskTransition: ReturnType<typeof vi.fn> }
	}

	return {
		coordinator: new SdkTaskControlCoordinator(options),
		options,
		state,
	}
}

interface MakeCoordinatorInput {
	activeSession: ReturnType<typeof makeActiveSession>
	task: ReturnType<typeof makeTask>
	hasHistoryItem: boolean
	clineMessages: ClineMessage[]
	isLegacyTask: boolean
	sessionStatus: string
	/** Task ids whose session is still live behind the view (a background tab). */
	liveSessions: string[]
}

function makeActiveSession() {
	return {
		sessionId: "session-123",
		sdkHost: {
			abort: vi.fn().mockResolvedValue(undefined),
			stop: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
		},
		unsubscribe: vi.fn(),
		isRunning: true,
	}
}

function makeTask(taskId: string, messages: ClineMessage[] = []) {
	return {
		taskId,
		messageStateHandler: {
			getClineMessages: vi.fn(() => messages),
			clear: vi.fn(),
		},
	}
}
