import { AsyncLocalStorage } from "node:async_hooks"
import { beforeEach, describe, expect, it, vi } from "vitest"

const exposure = vi.hoisted(() => ({
	ensureRemoteControlArmed: vi.fn(async (): Promise<{ armed: boolean; error?: string }> => ({ armed: true })),
	releaseRemoteControlArm: vi.fn(async () => {}),
}))

vi.mock("@/remote/exposure", () => ({
	ensureRemoteControlArmed: exposure.ensureRemoteControlArmed,
	releaseRemoteControlArm: exposure.releaseRemoteControlArm,
}))

import { Controller as SdkController } from "./SdkController"
import { createTaskProxy } from "./task-proxy"

/**
 * Tab-level behavior of the Controller, exercised through the prototype so the
 * test only needs the fields each method reads.
 */
function makeRuntime(sessionId: string, options: { pending?: boolean; prompt?: string } = {}) {
	const task = createTaskProxy(
		sessionId,
		async () => {},
		async () => {},
	)
	if (options.prompt) {
		task.messageStateHandler.addMessages([
			{
				ts: 1,
				type: "say",
				say: "task",
				text: options.prompt,
			},
		])
	}
	const minter = { bumpEpoch: vi.fn(() => 2) }
	return {
		sessionId,
		task,
		translator: { getMinter: () => minter },
		turnState: { set: vi.fn(), get: vi.fn(), touch: vi.fn() },
		messages: { dispose: vi.fn() },
		interactions: {
			hasPendingInteraction: () => options.pending ?? false,
			clearPending: vi.fn(),
		},
		remoteControlEnabled: false,
		minter,
	}
}

function makeSession(sessionId: string, isRunning: boolean) {
	return { sessionId, isRunning, sdkHost: { abort: vi.fn() }, unsubscribe: vi.fn() }
}

function makeController(runtimes: ReturnType<typeof makeRuntime>[], focusedId: string) {
	const sessions = runtimes.map((runtime) => makeSession(runtime.sessionId, true))
	// Production has ONE process-wide minter: every runtime's translator hands out
	// the same instance, so a fence bump from any tab moves the one epoch. Share it
	// here too, so `tabX.minter.bumpEpoch` observes bumps made through the view.
	const sharedMinter = runtimes[0]?.minter ?? { bumpEpoch: vi.fn(() => 2) }
	for (const runtime of runtimes) {
		runtime.minter = sharedMinter
		runtime.translator = { getMinter: () => sharedMinter }
	}
	const controller = Object.assign(Object.create(SdkController.prototype), {
		runtimes: new Map(runtimes.map((runtime) => [runtime.sessionId, runtime])),
		focusedTask: runtimes.find((runtime) => runtime.sessionId === focusedId)?.task,
		messageMinter: sharedMinter,
		idleTranslator: { getMinter: () => sharedMinter },
		sessions: {
			listSessions: () => sessions,
			getSession: (sessionId: string) => sessions.find((session) => session.sessionId === sessionId),
			// The sessions module owns which session is active; it does not move the
			// task view — the `task` setter does (see SdkController.focusTask).
			focusSession: vi.fn((_sessionId: string) => true),
			setFocusedSessionId: vi.fn(),
			endSession: vi.fn(async (sessionId: string) => {
				const index = sessions.findIndex((session) => session.sessionId === sessionId)
				if (index >= 0) {
					sessions.splice(index, 1)
				}
			}),
		},
		postStateToWebview: vi.fn(async () => {}),
		stateManager: {
			focusTask: vi.fn(async () => {}),
			getGlobalStateKey: vi.fn(() => []),
			setGlobalState: vi.fn(),
		},
		idleTurnState: { set: vi.fn(), get: vi.fn(), touch: vi.fn() },
		viewContext: new AsyncLocalStorage<{ viewId: string }>(),
		viewTaskIds: new Map<string, string>(),
		sessionEventListeners: [],
		remoteOriginatedTasks: 0,
	})
	return { controller, sessions }
}

describe("SdkController — open tabs", () => {
	it("lists every live session with its title and status", () => {
		const tabA = makeRuntime("tab-a", { prompt: "Fix the build\nand the tests" })
		const tabB = makeRuntime("tab-b", { prompt: "Write docs", pending: true })
		const { controller } = makeController([tabA, tabB], "tab-a")

		const tabs = SdkController.prototype.listOpenTasks.call(controller as never)

		expect(tabs).toEqual([
			{ id: "tab-a", title: "Fix the build", status: "running", focused: true, remote: false },
			{ id: "tab-b", title: "Write docs", status: "needs-input", focused: false, remote: false },
		])
	})

	it("falls back to the task id when a tab has no prompt yet", () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")

		expect(SdkController.prototype.listOpenTasks.call(controller as never)).toEqual([
			{ id: "tab-a", title: "tab-a", status: "running", focused: true, remote: false },
		])
	})

	it("counts the conversation the task view shows as an open tab before it has a session", () => {
		// Opened from history, or restored after a window reload: the task view
		// shows a conversation that has no live session yet. It is still an open
		// conversation — the remote-control chip reads the focused tab to offer
		// its switch, so without a tab the conversation could not be shared until
		// the user sent a prompt to start a session.
		const tabA = makeRuntime("tab-a", { prompt: "Restored conversation" })
		const { controller } = makeController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.focusedTask = tabA.task

		expect(SdkController.prototype.listOpenTasks.call(controller as never)).toEqual([
			{ id: "tab-a", title: "Restored conversation", status: "idle", focused: true, remote: false },
		])
	})

	it("lists a restored conversation once, not twice, when its session starts", () => {
		const tabA = makeRuntime("tab-a", { prompt: "Restored conversation" })
		const { controller } = makeController([tabA], "tab-a")

		expect(SdkController.prototype.listOpenTasks.call(controller as never)).toHaveLength(1)
	})

	it("reports a background tab's own title, phase and transcript", () => {
		const tabA = makeRuntime("tab-a", { prompt: "Fix the build" })
		const tabB = makeRuntime("tab-b", { prompt: "Write docs" })
		Object.assign(tabB.turnState, { currentPhase: "awaiting_followup" })
		const { controller } = makeController([tabA, tabB], "tab-a")

		const live = SdkController.prototype.conversationState.call(controller as never, "tab-b")

		expect(live?.title).toBe("Write docs")
		expect(live?.phase).toBe("awaiting_followup")
		expect(live?.messages.some((message) => message.say === "task" && message.text === "Write docs")).toBe(true)
		// Each tab answers for itself, and a task with no live session has no state.
		expect(SdkController.prototype.conversationState.call(controller as never, "tab-a")?.title).toBe("Fix the build")
		expect(SdkController.prototype.conversationState.call(controller as never, "missing")).toBeUndefined()
	})

	it("focuses a background tab without stopping or dropping the tab it left", async () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const { controller } = makeController([tabA, tabB], "tab-a")

		await SdkController.prototype.focusTask.call(controller as never, "tab-b")

		expect(controller.sessions.focusSession).toHaveBeenCalledWith("tab-b")
		expect(controller.focusedTask).toBe(tabB.task)
		// The fence moves so the next snapshot replaces the webview's transcript.
		expect(tabB.minter.bumpEpoch).toHaveBeenCalled()
		expect(controller.postStateToWebview).toHaveBeenCalled()
		// The tab we left keeps its runtime and its session.
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
		expect(controller.runtimes.has("tab-a")).toBe(true)
		expect(controller.sessions.endSession).not.toHaveBeenCalled()
	})

	it("bumps the replica fence when another conversation takes the view", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const { controller } = makeController([tabA, tabB], "tab-a")

		// A new tab (TaskService.newTask with newTab) installs its task through the
		// same setter. Without the bump the client keeps the old transcript and
		// merges the new conversation's rows into it (seq is process-wide).
		controller.task = tabB.task

		expect(controller.focusedTask).toBe(tabB.task)
		expect(tabB.minter.bumpEpoch).toHaveBeenCalledTimes(1)
	})

	it("does not bump the fence when the same conversation is re-installed", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([tabA], "tab-a")

		controller.task = tabA.task

		expect(tabA.minter.bumpEpoch).not.toHaveBeenCalled()
	})

	it("re-stamps the turn state of the conversation the view returns to", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const { controller } = makeController([tabA, tabB], "tab-a")

		// Writing in tab-b stamps its phase with the newest seq; coming back to
		// tab-a would hand the webview a phase it drops as stale (seq is
		// process-wide), leaving tab-b's "thinking" row on an idle conversation.
		controller.task = tabB.task
		expect(tabB.turnState.touch).toHaveBeenCalledTimes(1)

		controller.task = tabA.task
		expect(tabA.turnState.touch).toHaveBeenCalledTimes(1)
	})

	it("gives an editor-tab view its own conversation without moving the host focus", () => {
		const tabA = makeRuntime("tab-a", { prompt: "Sidebar conversation" })
		const tabB = makeRuntime("tab-b", { prompt: "Panel conversation" })
		const { controller } = makeController([tabA, tabB], "tab-a")

		// The panel opens tab-b in its own view; the sidebar keeps tab-a.
		controller.runInView("panel-1", () => {
			controller.task = tabB.task
		})

		expect(controller.focusedTask.taskId).toBe("tab-a")
		expect(controller.task?.taskId).toBe("tab-a")
		expect(controller.runInView("panel-1", () => controller.task?.taskId)).toBe("tab-b")

		// Each view's tab list marks its own conversation as the focused one.
		const sidebarTabs = SdkController.prototype.listOpenTasks.call(controller as never)
		expect(sidebarTabs.find((tab) => tab.id === "tab-a")?.focused).toBe(true)
		const panelTabs: { id: string; focused: boolean }[] = controller.runInView("panel-1", () =>
			SdkController.prototype.listOpenTasks.call(controller as never),
		)
		expect(panelTabs.find((tab) => tab.id === "tab-b")?.focused).toBe(true)
		expect(panelTabs.find((tab) => tab.id === "tab-a")?.focused).toBe(false)
	})

	it("re-stamps the home view's phase when the focused conversation is closed", () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")

		// Closing the view hands the client the idle tracker's phase. Its seq was minted
		// at construction, so without a touch a client that keeps only the highest-seq
		// TurnState would drop it and keep the closed conversation's "thinking + Cancel".
		controller.task = undefined

		expect(controller.idleTurnState.touch).toHaveBeenCalledTimes(1)
	})

	it("does nothing when the tab is already focused", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")

		await SdkController.prototype.focusTask.call(controller as never, "tab-a")

		expect(controller.sessions.focusSession).not.toHaveBeenCalled()
		expect(controller.postStateToWebview).not.toHaveBeenCalled()
	})

	it("closes a background tab and leaves the focused one streaming", async () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		const { controller } = makeController([tabA, tabB], "tab-a")

		await SdkController.prototype.closeTask.call(controller as never, "tab-b")

		expect(controller.sessions.endSession).toHaveBeenCalledWith("tab-b", "closeTask")
		expect(tabB.messages.dispose).toHaveBeenCalled()
		expect(tabB.interactions.clearPending).toHaveBeenCalled()
		expect(controller.runtimes.has("tab-b")).toBe(false)
		// Focus never moved and tab-a was untouched.
		expect(controller.focusedTask).toBe(tabA.task)
		expect(controller.sessions.focusSession).not.toHaveBeenCalled()
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("closing the focused tab hands focus to the next open tab", async () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		const { controller } = makeController([tabA, tabB], "tab-a")

		await SdkController.prototype.closeTask.call(controller as never, "tab-a")

		expect(controller.sessions.endSession).toHaveBeenCalledWith("tab-a", "closeTask")
		expect(tabA.messages.dispose).toHaveBeenCalled()
		expect(controller.runtimes.has("tab-a")).toBe(false)
		expect(controller.sessions.focusSession).toHaveBeenCalledWith("tab-b")
		expect(controller.focusedTask).toBe(tabB.task)
		expect(tabB.messages.dispose).not.toHaveBeenCalled()
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("closing the last tab returns the view to idle", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")

		await SdkController.prototype.closeTask.call(controller as never, "tab-a")

		expect(controller.focusedTask).toBeUndefined()
		expect(controller.runtimes.size).toBe(0)
		expect(controller.sessions.focusSession).not.toHaveBeenCalled()
		expect(controller.idleTurnState.set).toHaveBeenCalledWith("idle")
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("shows a live conversation by focus instead of reopening it from history", async () => {
		// Clicking the running conversation in the remote UI's Recents list (or
		// in the sidebar's history view) selects the task the view already holds.
		// Reopening it from history would end its session and abort the turn.
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const { controller } = makeController([tabA, tabB], "tab-a")
		const historyItem = { id: "tab-b", ts: 1, task: "second" }
		Object.assign(controller, {
			taskHistory: { findHistoryItem: vi.fn(async () => historyItem) },
			taskControl: {
				showTaskWithId: vi.fn(async () => {
					throw new Error("a live conversation must not be reopened from history")
				}),
			},
		})

		const response = await SdkController.prototype.showTaskWithId.call(controller as never, "tab-b")

		expect(response.id).toBe("tab-b")
		expect(controller.taskControl.showTaskWithId).not.toHaveBeenCalled()
		// Both sessions are still there; only the view's focus moved.
		expect(controller.sessions.endSession).not.toHaveBeenCalled()
		expect(controller.sessions.focusSession).toHaveBeenCalledWith("tab-b")
		expect(controller.focusedTask).toBe(tabB.task)
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
	})

	it("re-selecting the focused conversation leaves the running turn alone", async () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([tabA], "tab-a")
		Object.assign(controller, {
			taskHistory: { findHistoryItem: vi.fn(async () => ({ id: "tab-a", ts: 1, task: "first" })) },
			taskControl: {
				showTaskWithId: vi.fn(async () => {
					throw new Error("a live conversation must not be reopened from history")
				}),
			},
		})

		const response = await SdkController.prototype.showTaskWithId.call(controller as never, "tab-a")

		expect(response.id).toBe("tab-a")
		expect(controller.taskControl.showTaskWithId).not.toHaveBeenCalled()
		expect(controller.sessions.endSession).not.toHaveBeenCalled()
		expect(controller.sessions.focusSession).not.toHaveBeenCalled()
		expect(controller.focusedTask).toBe(tabA.task)
	})

	it("still opens a conversation with no live session from history", async () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([tabA], "tab-a")
		const historyItem = { id: "old-task", ts: 1, task: "an older conversation" }
		const showTaskWithId = vi.fn(async () => historyItem)
		Object.assign(controller, {
			taskHistory: { findHistoryItem: vi.fn(async () => undefined) },
			taskControl: { showTaskWithId },
		})

		const response = await SdkController.prototype.showTaskWithId.call(controller as never, "old-task")

		expect(response.id).toBe("old-task")
		expect(showTaskWithId).toHaveBeenCalledWith("old-task")
	})

	it("keeps a running conversation alive when another conversation is opened from history", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([tabA], "tab-a")
		const historyTask = createTaskProxy(
			"old-task",
			async () => {},
			async () => {},
		)
		const historyRuntime = { ...makeRuntime("old-task"), task: historyTask }
		Object.assign(controller, { createRuntime: vi.fn(() => historyRuntime) })

		controller.task = historyTask

		// The view moved on to a conversation with no live session; the one it left
		// keeps running as a background tab — its runtime and session both stay.
		expect(controller.focusedTask).toBe(historyTask)
		expect(controller.sessions.endSession).not.toHaveBeenCalled()
		expect(controller.sessions.getSession("tab-a")).toBeDefined()
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
		// Nothing is focused at the session level: "the active session" must not
		// resolve to the tab the user is not looking at.
		expect(controller.sessions.setFocusedSessionId).toHaveBeenCalledWith(undefined)
	})

	it("keeps a running conversation alive when the view is cleared for a new task", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([tabA], "tab-a")

		controller.task = undefined

		// "New Task" clears the view; the conversation it showed keeps running and
		// stays listed as an open tab.
		expect(controller.focusedTask).toBeUndefined()
		expect(controller.sessions.endSession).not.toHaveBeenCalled()
		expect(controller.sessions.getSession("tab-a")).toBeDefined()
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
		expect(controller.sessions.setFocusedSessionId).toHaveBeenCalledWith(undefined)
		expect(controller.idleTurnState.touch).toHaveBeenCalled()
	})
})

describe("SdkController — per-device remote views", () => {
	it("starts a device on the conversation the host has focused when it is shared", () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		tabA.remoteControlEnabled = true
		tabB.remoteControlEnabled = true
		const { controller } = makeController([tabA, tabB], "tab-a")

		SdkController.prototype.ensureRemoteView.call(controller as never, "remote:phone-1")

		// The device sees the same conversation the sidebar shows, so a phone that
		// just connected is not staring at a blank screen.
		const shown = controller.runInView("remote:phone-1", () => controller.task?.taskId)
		expect(shown).toBe("tab-a")
		// The host's own focus never moved.
		expect(controller.focusedTask.taskId).toBe("tab-a")
	})

	it("falls back to the newest shared conversation when the focused one is not shared", () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		const tabC = makeRuntime("tab-c")
		tabB.remoteControlEnabled = true
		tabC.remoteControlEnabled = true
		const { controller } = makeController([tabA, tabB, tabC], "tab-a")

		SdkController.prototype.ensureRemoteView.call(controller as never, "remote:phone-1")

		// tab-a (the host's focused conversation) is not shared, so the device lands
		// on the newest shared one instead of on a conversation it may not read.
		expect(controller.runInView("remote:phone-1", () => controller.task?.taskId)).toBe("tab-c")
	})

	it("leaves a device on the conversation it picked for itself", () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		tabA.remoteControlEnabled = true
		tabB.remoteControlEnabled = true
		const { controller } = makeController([tabA, tabB], "tab-a")
		controller.runInView("remote:phone-1", () => {
			controller.task = tabB.task
		})

		// The host focuses another conversation: the device keeps its own.
		controller.focusedTask = tabA.task
		SdkController.prototype.ensureRemoteView.call(controller as never, "remote:phone-1")

		expect(controller.runInView("remote:phone-1", () => controller.task?.taskId)).toBe("tab-b")
	})

	it("moves a device off a conversation that is no longer shared", () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		tabA.remoteControlEnabled = true
		tabB.remoteControlEnabled = true
		const { controller } = makeController([tabA, tabB], "tab-a")
		controller.runInView("remote:phone-1", () => {
			controller.task = tabB.task
		})

		// tab-b's switch goes off: the device must not keep showing it.
		tabB.remoteControlEnabled = false
		SdkController.prototype["rebindRemoteViews"].call(controller as never)

		expect(controller.runInView("remote:phone-1", () => controller.task?.taskId)).toBe("tab-a")
	})

	it("ignores view ids that are not device views", () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		tabA.remoteControlEnabled = true
		const { controller } = makeController([tabA, tabB], "tab-a")

		// A webview panel's own view is bound by the panel, never seeded here.
		SdkController.prototype.ensureRemoteView.call(controller as never, "panel-1")

		expect(controller.viewTaskIds.has("panel-1")).toBe(false)
	})
})

describe("SdkController — open conversations across a window reload", () => {
	function stateWith(values: Record<string, unknown>) {
		return vi.fn((key: string) => values[key])
	}

	/** A controller whose remembered-tabs record and workspace are stubbed. */
	function withSavedTabs(saved: Record<string, unknown>, workspace = "/work/app") {
		const { controller } = makeController([], "")
		controller.stateManager.getGlobalStateKey = stateWith(saved) as never
		Object.assign(controller, { openTabsWorkspace: workspace })
		return controller
	}

	it("remembers the open conversations and the one the view shows", async () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		const { controller } = makeController([tabA, tabB], "tab-a")
		const saved = new Map<string, unknown>()
		controller.stateManager.getGlobalStateKey = vi.fn((key: string) => saved.get(key)) as never
		controller.stateManager.setGlobalState = vi.fn((key: string, value: unknown) => {
			saved.set(key, value)
		}) as never
		Object.assign(controller, { openTabsWorkspace: "/work/app", openTabsRestored: true })

		await SdkController.prototype["rememberOpenTabs"].call(controller as never)

		expect(saved.get("openTaskViewState")).toEqual({
			workspace: "/work/app",
			ids: ["tab-a", "tab-b"],
			focused: "tab-a",
			onDraft: false,
		})
	})

	it("does not remember the empty startup tabs over the record it is about to read", async () => {
		// A state push can land before the restore has run (the webview resolves
		// while the transcripts load). With no sessions yet it would write an empty
		// record and erase the conversations the window left open.
		const { controller } = makeController([], "")
		const saved = new Map<string, unknown>([
			["openTaskViewState", { workspace: "", ids: ["tab-a"], focused: "tab-a", onDraft: false }],
		])
		controller.stateManager.getGlobalStateKey = vi.fn((key: string) => saved.get(key)) as never
		controller.stateManager.setGlobalState = vi.fn((key: string, value: unknown) => {
			saved.set(key, value)
		}) as never

		await SdkController.prototype["rememberOpenTabs"].call(controller as never)

		expect(saved.get("openTaskViewState")).toEqual({
			workspace: "",
			ids: ["tab-a"],
			focused: "tab-a",
			onDraft: false,
		})
	})

	it("marks the new-task screen so a reload does not steal the draft", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")
		controller.focusedTask = undefined
		const saved = new Map<string, unknown>()
		controller.stateManager.getGlobalStateKey = vi.fn((key: string) => saved.get(key)) as never
		controller.stateManager.setGlobalState = vi.fn((key: string, value: unknown) => {
			saved.set(key, value)
		}) as never
		Object.assign(controller, { openTabsWorkspace: "/work/app", openTabsRestored: true })

		await SdkController.prototype["rememberOpenTabs"].call(controller as never)

		// The tab stays open behind the draft; only the focus is "nothing".
		expect(saved.get("openTaskViewState")).toEqual({
			workspace: "/work/app",
			ids: ["tab-a"],
			focused: undefined,
			onDraft: true,
		})
	})

	it("reopens the conversations and puts focus back where it was", async () => {
		const controller = withSavedTabs({
			openTaskViewState: {
				workspace: "/work/app",
				ids: ["tab-a", "tab-b"],
				focused: "tab-b",
				onDraft: false,
			},
		})
		const opened: string[] = []
		const focused: string[] = []
		Object.assign(controller, {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			showTaskWithId: vi.fn(async (id: string) => {
				opened.push(id)
			}),
			focusTask: vi.fn(async (id: string) => {
				focused.push(id)
			}),
		})

		await SdkController.prototype.restoreOpenTabs.call(controller as never)

		expect(opened).toEqual(["tab-a", "tab-b"])
		expect(focused).toEqual(["tab-b"])
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("keeps the new-task screen when the window was left on it", async () => {
		const controller = withSavedTabs({
			openTaskViewState: { workspace: "/work/app", ids: ["tab-a"], focused: undefined, onDraft: true },
		})
		const clearTask = vi.fn(async () => {})
		const focusTask = vi.fn(async () => {})
		Object.assign(controller, {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			showTaskWithId: vi.fn(async () => {}),
			focusTask,
			clearTask,
		})

		await SdkController.prototype.restoreOpenTabs.call(controller as never)

		expect(clearTask).toHaveBeenCalledTimes(1)
		expect(focusTask).not.toHaveBeenCalled()
	})

	it("restores only once per window", async () => {
		const controller = withSavedTabs({
			openTaskViewState: { workspace: "/work/app", ids: ["tab-a"], focused: "tab-a", onDraft: false },
		})
		const showTaskWithId = vi.fn(async () => {})
		Object.assign(controller, {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			showTaskWithId,
			focusTask: vi.fn(async () => {}),
		})

		await SdkController.prototype.restoreOpenTabs.call(controller as never)
		await SdkController.prototype.restoreOpenTabs.call(controller as never)

		expect(showTaskWithId).toHaveBeenCalledTimes(1)
	})

	it("leaves another window's tabs alone", async () => {
		// A second window on another project saved last: this window must not
		// reopen its conversations.
		const controller = withSavedTabs(
			{ openTaskViewState: { workspace: "/work/other", ids: ["tab-a"], focused: "tab-a", onDraft: false } },
			"/work/app",
		)
		const showTaskWithId = vi.fn(async () => {})
		Object.assign(controller, {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			showTaskWithId,
			focusTask: vi.fn(async () => {}),
		})

		await SdkController.prototype.restoreOpenTabs.call(controller as never)

		expect(showTaskWithId).not.toHaveBeenCalled()
	})

	it("re-arms the bridge for a restored conversation whose switch was on", async () => {
		// A restored conversation has no session start to re-arm the bridge the way
		// a new one does (onTaskInstalled): without this the switch would read "on"
		// while nothing is listening for paired devices.
		const controller = withSavedTabs({
			openTaskViewState: { workspace: "/work/app", ids: ["tab-a"], focused: "tab-a", onDraft: false },
		})
		const tabA = makeRuntime("tab-a", { prompt: "Shared conversation" })
		tabA.remoteControlEnabled = true
		controller.runtimes.set("tab-a", tabA as never)
		Object.assign(controller, {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			showTaskWithId: vi.fn(async () => {}),
			focusTask: vi.fn(async () => {}),
		})
		exposure.ensureRemoteControlArmed.mockClear()

		await SdkController.prototype.restoreOpenTabs.call(controller as never)

		expect(exposure.ensureRemoteControlArmed).toHaveBeenCalledTimes(1)
	})

	it("keeps the restored conversation in the record while it has no session", async () => {
		// The next state push after a reload must not write an empty record over
		// the restored tabs: the restored conversation has no live session yet.
		const tabA = makeRuntime("tab-a", { prompt: "Restored conversation" })
		const { controller } = makeController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.focusedTask = tabA.task
		const saved = new Map<string, unknown>()
		controller.stateManager.getGlobalStateKey = vi.fn((key: string) => saved.get(key)) as never
		controller.stateManager.setGlobalState = vi.fn((key: string, value: unknown) => {
			saved.set(key, value)
		}) as never
		Object.assign(controller, { openTabsWorkspace: "/work/app", openTabsRestored: true })

		await SdkController.prototype["rememberOpenTabs"].call(controller as never)

		expect(saved.get("openTaskViewState")).toEqual({
			workspace: "/work/app",
			ids: ["tab-a"],
			focused: "tab-a",
			onDraft: false,
		})
	})

	it("restores in a window whose workspace cannot be named", async () => {
		// An empty window (or a host that has not answered yet) resolves to no
		// workspace at all: that is "unknown", not "a different window", so the
		// tabs it saved must still come back.
		const controller = withSavedTabs(
			{ openTaskViewState: { workspace: "/work/app", ids: ["tab-a"], focused: "tab-a", onDraft: false } },
			"",
		)
		const showTaskWithId = vi.fn(async () => {})
		Object.assign(controller, {
			waitForInitialRemoteConfig: vi.fn(async () => {}),
			showTaskWithId,
			focusTask: vi.fn(async () => {}),
		})

		await SdkController.prototype.restoreOpenTabs.call(controller as never)

		expect(showTaskWithId).toHaveBeenCalledWith("tab-a")
	})
})

describe("SdkController — per-conversation remote control", () => {
	beforeEach(() => {
		exposure.ensureRemoteControlArmed.mockClear()
		exposure.ensureRemoteControlArmed.mockResolvedValue({ armed: true })
		exposure.releaseRemoteControlArm.mockClear()
	})

	it("shares one conversation without sharing the others", async () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const { controller } = makeController([tabA, tabB], "tab-a")

		await SdkController.prototype.setRemoteControlEnabled.call(controller as never, "tab-a", true)

		expect(exposure.ensureRemoteControlArmed).toHaveBeenCalledTimes(1)
		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never, "tab-a")).toBe(true)
		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never, "tab-b")).toBe(false)
		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never)).toBe(true)
		const tabs = SdkController.prototype.listOpenTasks.call(controller as never)
		expect(tabs.map((tab: { id: string; remote: boolean }) => [tab.id, tab.remote])).toEqual([
			["tab-a", true],
			["tab-b", false],
		])
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("shares a conversation restored after a reload without a prompt being sent", async () => {
		// The restored conversation has no live session, only a runtime: the
		// switch must still work, and its tab must report the shared state so the
		// chip and the frame sent to paired devices agree.
		const tabA = makeRuntime("tab-a", { prompt: "Restored conversation" })
		const { controller } = makeController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.focusedTask = tabA.task

		await SdkController.prototype.setRemoteControlEnabled.call(controller as never, "tab-a", true)

		expect(exposure.ensureRemoteControlArmed).toHaveBeenCalledTimes(1)
		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never)).toBe(true)
		const tabs = SdkController.prototype.listOpenTasks.call(controller as never)
		expect(tabs.map((tab: { id: string; remote: boolean; focused: boolean }) => [tab.id, tab.remote, tab.focused])).toEqual([
			["tab-a", true, true],
		])
	})

	it("leaves the switch off when the bridge cannot be armed", async () => {
		exposure.ensureRemoteControlArmed.mockResolvedValue({ armed: false, error: "port 8899 in use" })
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")

		await expect(SdkController.prototype.setRemoteControlEnabled.call(controller as never, "tab-a", true)).rejects.toThrow(
			"port 8899 in use",
		)

		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never, "tab-a")).toBe(false)
		expect(controller.postStateToWebview).not.toHaveBeenCalled()
	})

	it("releases an implicitly armed bridge only after the last shared conversation is turned off", async () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		const { controller } = makeController([tabA, tabB], "tab-a")
		const set = (id: string, enabled: boolean) =>
			SdkController.prototype.setRemoteControlEnabled.call(controller as never, id, enabled)

		await set("tab-a", true)
		await set("tab-b", true)
		await set("tab-a", false)
		expect(exposure.releaseRemoteControlArm).not.toHaveBeenCalled()

		await set("tab-b", false)
		expect(exposure.releaseRemoteControlArm).toHaveBeenCalledTimes(1)
		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never)).toBe(false)
	})

	it("refuses to share when no conversation is open", async () => {
		const { controller } = makeController([], "")

		await expect(SdkController.prototype.setRemoteControlEnabled.call(controller as never, undefined, true)).rejects.toThrow(
			"No open conversation",
		)
		expect(exposure.ensureRemoteControlArmed).not.toHaveBeenCalled()
	})

	it("releases the bridge when the last shared conversation is closed", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")
		await SdkController.prototype.setRemoteControlEnabled.call(controller as never, "tab-a", true)
		exposure.releaseRemoteControlArm.mockClear()

		await SdkController.prototype.closeTask.call(controller as never, "tab-a")

		expect(exposure.releaseRemoteControlArm).toHaveBeenCalledTimes(1)
	})

	it("remembers a shared conversation so it comes back shared after a reload", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")
		let persisted: string[] = []
		controller.stateManager.getGlobalStateKey = vi.fn(() => persisted) as never
		controller.stateManager.setGlobalState = vi.fn((_key: string, value: string[]) => {
			persisted = value
		}) as never

		await SdkController.prototype.setRemoteControlEnabled.call(controller as never, "tab-a", true)
		expect(persisted).toEqual(["tab-a"])

		// A fresh controller after a reload reads the switch back from persisted state.
		const reloaded = makeController([makeRuntime("tab-a")], "tab-a")
		reloaded.controller.stateManager.getGlobalStateKey = vi.fn(() => persisted) as never
		const shared = (SdkController.prototype as unknown as { isTaskSharedWithRemote: (id: string) => boolean })
			.isTaskSharedWithRemote
		expect(shared.call(reloaded.controller as never, "tab-a")).toBe(true)
		expect(shared.call(reloaded.controller as never, "tab-b")).toBe(false)

		await SdkController.prototype.setRemoteControlEnabled.call(controller as never, "tab-a", false)
		expect(persisted).toEqual([])
	})

	it("re-arms the bridge when a shared conversation is installed after a reload", async () => {
		const tabA = makeRuntime("tab-a")
		tabA.remoteControlEnabled = true
		const { controller } = makeController([tabA], "tab-a")
		exposure.ensureRemoteControlArmed.mockClear()

		SdkController.prototype["rearmRestoredRemoteControl"].call(controller as never, tabA as never)
		await Promise.resolve()

		expect(exposure.ensureRemoteControlArmed).toHaveBeenCalledTimes(1)
		expect(tabA.remoteControlEnabled).toBe(true)
	})

	it("turns the restored switch back off when the bridge cannot be armed", async () => {
		const tabA = makeRuntime("tab-a")
		tabA.remoteControlEnabled = true
		const { controller } = makeController([tabA], "tab-a")
		const persisted = ["tab-a"]
		controller.stateManager.getGlobalStateKey = vi.fn(() => persisted) as never
		controller.stateManager.setGlobalState = vi.fn() as never
		exposure.ensureRemoteControlArmed.mockResolvedValue({ armed: false, error: "port 8899 in use" })

		SdkController.prototype["rearmRestoredRemoteControl"].call(controller as never, tabA as never)
		await Promise.resolve()
		await Promise.resolve()

		expect(tabA.remoteControlEnabled).toBe(false)
		expect(controller.stateManager.setGlobalState).toHaveBeenCalledWith("remoteSharedTaskIds", [])
		expect(controller.postStateToWebview).toHaveBeenCalled()
	})

	it("forgets a conversation when its history is deleted", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")
		controller.stateManager.getGlobalStateKey = vi.fn(() => ["tab-a", "tab-b"]) as never
		controller.stateManager.setGlobalState = vi.fn() as never
		Object.assign(controller, { taskHistory: { deleteTaskFromState: vi.fn(async () => []) } })

		await SdkController.prototype.deleteTaskFromState.call(controller as never, "tab-a")

		expect(controller.stateManager.setGlobalState).toHaveBeenCalledWith("remoteSharedTaskIds", ["tab-b"])
	})

	it("shares a task started by a paired remote device", async () => {
		const tabA = makeRuntime("tab-a")
		const { controller } = makeController([tabA], "tab-a")
		const share = (
			SdkController.prototype as unknown as {
				shareIfRemoteOriginated: (this: never, taskId: string | undefined, remote: boolean) => Promise<string | undefined>
			}
		).shareIfRemoteOriginated

		await SdkController.prototype.runRemoteOriginatedTask.call(controller as never, async () => {
			expect((controller as unknown as { remoteOriginatedTasks: number }).remoteOriginatedTasks).toBe(1)
			await share.call(controller as never, "tab-a", true)
		})

		expect(SdkController.prototype.isRemoteControlEnabled.call(controller as never, "tab-a")).toBe(true)
		expect((controller as unknown as { remoteOriginatedTasks: number }).remoteOriginatedTasks).toBe(0)
	})
})

describe("SdkController — conversations as VS Code editor tabs", () => {
	/** A controller with no live sessions: an idle conversation opened from history. */
	function idleController(runtimes: ReturnType<typeof makeRuntime>[], focusedId: string) {
		const { controller } = makeController(runtimes, focusedId)
		controller.sessions.getSession = vi.fn(() => undefined)
		return controller
	}

	it("points the host's task view at the conversation an editor tab shows", async () => {
		// The user clicks a conversation's tab: the sidebar — and every paired
		// remote device that has not picked a conversation of its own — follows it,
		// without re-reading its transcript from history.
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const controller = idleController([tabA, tabB], "tab-a")
		controller.runInView("panel-1", () => {
			controller.task = tabB.task
		})

		await SdkController.prototype.followConversation.call(controller as never, "tab-b")

		expect(controller.focusedTask).toBe(tabB.task)
		expect(controller.postStateToWebview).toHaveBeenCalled()
		// The sidebar sends with the model, mode and settings of the conversation
		// it is showing, not of the one the view left.
		expect(controller.sessions.focusSession).toHaveBeenCalledWith("tab-b")
		expect(controller.stateManager.focusTask).toHaveBeenCalledWith("tab-b")
		// The conversation the host view left had nothing behind it any more.
		expect(tabA.messages.dispose).toHaveBeenCalled()
		// The tab still shows tab-b, so its runtime stays.
		expect(tabB.messages.dispose).not.toHaveBeenCalled()
	})

	it("keeps a conversation's runtime when a tab still shows it after the host view leaves", async () => {
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const tabC = makeRuntime("tab-c", { prompt: "third" })
		const controller = idleController([tabB, tabC], "tab-b")
		controller.runInView("panel-1", () => {
			controller.task = tabB.task
		})

		await SdkController.prototype.followConversation.call(controller as never, "tab-c")

		expect(controller.focusedTask).toBe(tabC.task)
		// tab-b is off the host view but still on screen in its own tab.
		expect(tabB.messages.dispose).not.toHaveBeenCalled()
		expect(controller.runtimes.has("tab-b")).toBe(true)
	})

	it("does not re-post state when the tab's conversation is already the host's", async () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const controller = idleController([tabA], "tab-a")

		await SdkController.prototype.followConversation.call(controller as never, "tab-a")

		expect(controller.postStateToWebview).not.toHaveBeenCalled()
		expect(controller.stateManager.focusTask).not.toHaveBeenCalled()
	})

	it("drops a closed tab's view and its runtime once nothing shows the conversation", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.runInView("panel-1", () => {
			controller.task = tabA.task
		})

		SdkController.prototype.releaseView.call(controller as never, "panel-1")

		expect(controller.viewTaskIds.has("panel-1")).toBe(false)
		expect(tabA.messages.dispose).toHaveBeenCalled()
		expect(controller.runtimes.has("tab-a")).toBe(false)
	})

	it("keeps a conversation's runtime when the host view still shows it", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.focusedTask = tabA.task
		controller.runInView("panel-1", () => {
			controller.task = tabA.task
		})

		SdkController.prototype.releaseView.call(controller as never, "panel-1")

		expect(controller.viewTaskIds.has("panel-1")).toBe(false)
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
		expect(controller.runtimes.has("tab-a")).toBe(true)
	})

	it("drops the runtime of the conversation an editor tab moved on from", () => {
		// A tab picking another conversation from its history leaves the one it
		// showed: with no session and no other view behind it, its transcript must
		// not stay in memory for the rest of the window.
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const controller = idleController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.runtimes.set("tab-b", tabB as never)
		controller.runInView("panel-1", () => {
			controller.task = tabA.task
		})

		controller.runInView("panel-1", () => {
			controller.task = tabB.task
		})

		expect(tabA.messages.dispose).toHaveBeenCalled()
		expect(controller.runtimes.has("tab-a")).toBe(false)
		expect(controller.runInView("panel-1", () => controller.task?.taskId)).toBe("tab-b")
	})

	it("keeps a conversation's runtime when the sidebar still shows it", () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const tabB = makeRuntime("tab-b", { prompt: "second" })
		const controller = idleController([tabA], "tab-a")
		controller.runtimes.set("tab-b", tabB as never)
		controller.runInView("panel-1", () => {
			controller.task = tabA.task
		})

		controller.runInView("panel-1", () => {
			controller.task = tabB.task
		})

		// The sidebar is showing tab-a, so the tab leaving it does not end it.
		expect(tabA.messages.dispose).not.toHaveBeenCalled()
		expect(controller.runtimes.has("tab-a")).toBe(true)
	})

	it("knows which conversations are on screen in some view", () => {
		const tabA = makeRuntime("tab-a")
		const tabB = makeRuntime("tab-b")
		const tabC = makeRuntime("tab-c")
		const controller = idleController([tabA, tabB, tabC], "tab-a")
		controller.runInView("panel-1", () => {
			controller.task = tabB.task
		})

		expect(SdkController.prototype.isShownInAnyView.call(controller as never, "tab-a")).toBe(true)
		expect(SdkController.prototype.isShownInAnyView.call(controller as never, "tab-b")).toBe(true)
		expect(SdkController.prototype.isShownInAnyView.call(controller as never, "tab-c")).toBe(false)
		expect(SdkController.prototype.isShownInAnyView.call(controller as never, undefined)).toBe(false)
	})

	it("sends an editor tab back to its welcome screen when its conversation is closed", async () => {
		const tabA = makeRuntime("tab-a", { prompt: "first" })
		const { controller } = makeController([], "")
		controller.runtimes.set("tab-a", tabA as never)
		controller.runInView("panel-1", () => {
			controller.task = tabA.task
		})

		await SdkController.prototype.closeTask.call(controller as never, "tab-a")

		expect(controller.viewTaskIds.has("panel-1")).toBe(false)
		expect(controller.runInView("panel-1", () => controller.task)).toBeUndefined()
	})

	it("schedules the state flush in the default view, never the panel's", async () => {
		// Node's async context carries a view id into every timer a panel's
		// request creates, so a flush scheduled from one of them would build the
		// panel's snapshot and hand it to the sidebar as its own.
		const { controller } = makeController([], "")
		const seen: Array<string | undefined> = []
		Object.assign(controller, {
			isDisposed: false,
			statePostDebouncer: {
				post: () => {
					seen.push(controller.currentViewId())
					return Promise.resolve()
				},
			},
		})

		await controller.runInView("panel-1", () => SdkController.prototype.postStateToWebview.call(controller as never))

		expect(seen).toEqual([undefined])
	})

	it("keeps the panel's view out of the work that outlives its request", async () => {
		const { controller } = makeController([], "")
		const viewAfterATimer = () =>
			new Promise<string | undefined>((resolve) => {
				setTimeout(() => resolve(controller.currentViewId()), 0)
			})

		// A timer the request created still runs under the panel's view...
		const inherited = await controller.runInView("panel-1", viewAfterATimer)
		// ...and work meant to outlive the request resolves the host's own view.
		const own = await controller.runInView("panel-1", () => controller.runInDefaultView(viewAfterATimer))

		expect(inherited).toBe("panel-1")
		expect(own).toBeUndefined()
	})
})
