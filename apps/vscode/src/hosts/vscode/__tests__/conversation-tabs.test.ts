import { describe, expect, it, vi } from "vitest"
import type * as vscode from "vscode"
import { ConversationTabs, conversationTabTitle, NEW_CONVERSATION_TITLE } from "../conversation-tabs"

/** A stand-in for a VS Code webview panel: the events the registry listens to. */
function makePanel() {
	const onDispose: Array<() => void> = []
	const onViewState: Array<() => void> = []
	const panel = {
		title: NEW_CONVERSATION_TITLE,
		active: false,
		webview: {} as vscode.Webview,
		reveal: vi.fn(),
		onDidDispose: (handler: () => void) => {
			onDispose.push(handler)
			return { dispose() {} }
		},
		onDidChangeViewState: (handler: () => void) => {
			onViewState.push(handler)
			return { dispose() {} }
		},
		/** Closes the tab the way VS Code does. */
		close: () => {
			for (const handler of onDispose) {
				handler()
			}
		},
		/** Makes the tab the active editor. */
		activate: () => {
			panel.active = true
			for (const handler of onViewState) {
				handler()
			}
		},
	}
	return panel
}

function setup() {
	const created: ReturnType<typeof makePanel>[] = []
	const onActivate = vi.fn()
	const tabs = new ConversationTabs({
		createPanel: () => {
			const panel = makePanel()
			created.push(panel)
			return panel as unknown as vscode.WebviewPanel
		},
		onActivate,
	})
	return { tabs, created, onActivate }
}

describe("ConversationTabs", () => {
	it("opens a conversation in its own editor tab, named after nothing yet", () => {
		const { tabs, created } = setup()

		const panel = tabs.open("conv-1")

		expect(created).toHaveLength(1)
		expect(panel).toBe(created[0])
		expect(panel.title).toBe(NEW_CONVERSATION_TITLE)
		// The conversation is known before the webview has spoken: the view can
		// only be bound once the webview names itself, so the tab holds it pending.
		expect(tabs.taskIdFor(panel)).toBe("conv-1")
		expect(tabs.takePendingTask(panel, "view-1")).toBe("conv-1")
	})

	it("reveals the tab a conversation already has instead of opening a second one", () => {
		const { tabs, created } = setup()
		const first = tabs.open("conv-1")

		const second = tabs.open("conv-1")

		expect(created).toHaveLength(1)
		expect(second).toBe(first)
		expect(created[0].reveal).toHaveBeenCalled()
	})

	it("opens a new conversation tab with no conversation yet", () => {
		const { tabs, created } = setup()

		const panel = tabs.open(undefined)

		expect(created).toHaveLength(1)
		expect(tabs.taskIdFor(panel)).toBeUndefined()
		// Nothing to bind: the tab starts on the welcome screen.
		expect(tabs.takePendingTask(panel, "view-1")).toBeUndefined()
	})

	it("hands the pending conversation over once, when the webview names itself", () => {
		const { tabs } = setup()
		const panel = tabs.open("conv-1")

		expect(tabs.takePendingTask(panel, "view-1")).toBe("conv-1")
		expect(tabs.takePendingTask(panel, "view-1")).toBeUndefined()
		expect(tabs.viewIdFor(panel)).toBe("view-1")
	})

	it("follows a new conversation tab that opens an old conversation from its history", () => {
		const { tabs, created } = setup()
		const panel = tabs.open(undefined)

		tabs.bind(panel, "conv-1")
		tabs.setTitle(panel, "Fix the login bug")

		expect(panel.title).toBe("Fix the login bug")
		expect(tabs.panelForTask("conv-1")).toBe(panel)
		// A conversation is in one tab only: reopening it reveals that tab.
		expect(tabs.open("conv-1")).toBe(panel)
		expect(created).toHaveLength(1)
	})

	it("moves the tab's claim when the conversation it shows changes", () => {
		const { tabs } = setup()
		const panel = tabs.open("conv-1")

		tabs.bind(panel, "conv-2")

		expect(tabs.panelForTask("conv-1")).toBeUndefined()
		expect(tabs.panelForTask("conv-2")).toBe(panel)
	})

	it("tells the host which conversation became the active editor", () => {
		const { tabs, created, onActivate } = setup()
		const panel = tabs.open("conv-1")
		tabs.bind(panel, "conv-1")

		created[0].activate()

		expect(onActivate).toHaveBeenCalledWith("conv-1")
	})

	it("tells the host when an active tab picks a conversation from its history", () => {
		const { tabs, created, onActivate } = setup()
		const panel = tabs.open(undefined)
		created[0].activate()
		expect(onActivate).not.toHaveBeenCalled()

		tabs.bind(panel, "conv-1")

		expect(onActivate).toHaveBeenCalledWith("conv-1")
	})

	it("does not tell the host again for the same conversation", () => {
		const { tabs, created, onActivate } = setup()
		const panel = tabs.open(undefined)
		created[0].activate()

		tabs.bind(panel, "conv-1")
		tabs.bind(panel, "conv-1")
		tabs.setTitle(panel, "Fix the build")

		expect(onActivate).toHaveBeenCalledTimes(1)
	})

	it("says nothing about a new conversation tab that is still empty", () => {
		const { tabs, created, onActivate } = setup()
		tabs.open(undefined)

		created[0].activate()

		expect(onActivate).not.toHaveBeenCalled()
	})

	it("forgets a tab when VS Code closes it", () => {
		const { tabs, created } = setup()
		const panel = tabs.open("conv-1")

		created[0].close()

		expect(tabs.panelForTask("conv-1")).toBeUndefined()
		expect(tabs.taskIdFor(panel)).toBeUndefined()
	})

	it("ignores what a tab renders before its webview has been given its conversation", () => {
		const { tabs } = setup()
		const panel = tabs.open("conv-1")

		// The webview's first render has no state yet: it cannot un-bind the tab.
		tabs.bind(panel, undefined)

		expect(tabs.taskIdFor(panel)).toBe("conv-1")
		expect(tabs.panelForTask("conv-1")).toBe(panel)
	})

	it("adopts a tab VS Code restored after a reload", () => {
		const { tabs } = setup()
		const restored = makePanel()

		tabs.adopt(restored as unknown as vscode.WebviewPanel, "conv-1")

		expect(tabs.panelForTask("conv-1")).toBe(restored)
		expect(tabs.takePendingTask(restored as unknown as vscode.WebviewPanel, "view-9")).toBe("conv-1")
	})
})

describe("conversationTabTitle", () => {
	it("uses the conversation's first line", () => {
		expect(conversationTabTitle("Fix the build\nand the tests")).toBe("Fix the build")
	})

	it("falls back to the placeholder when there is no title", () => {
		expect(conversationTabTitle(undefined)).toBe(NEW_CONVERSATION_TITLE)
		expect(conversationTabTitle("   ")).toBe(NEW_CONVERSATION_TITLE)
	})

	it("elides a title too long for a tab", () => {
		const title = conversationTabTitle("x".repeat(200))

		expect(title).toHaveLength(60)
		expect(title.endsWith("…")).toBe(true)
	})
})
