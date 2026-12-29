import type * as vscode from "vscode"

/** Title a conversation tab shows until its conversation has a name. */
export const NEW_CONVERSATION_TITLE = "New Conversation"

/** Longest title an editor tab shows before it is elided. */
const MAX_TAB_TITLE = 60

/**
 * The title of a conversation's editor tab: the conversation's own title (the
 * first prompt of its transcript, see SdkController.listOpenTasks), one line and
 * short enough to read in a tab, or the new-conversation placeholder.
 */
export function conversationTabTitle(title: string | undefined): string {
	const line = title?.split("\n")[0]?.trim()
	if (!line) {
		return NEW_CONVERSATION_TITLE
	}
	return line.length > MAX_TAB_TITLE ? `${line.slice(0, MAX_TAB_TITLE - 1)}…` : line
}

export interface ConversationTabsOptions {
	/**
	 * Creates the panel that shows a conversation. `taskId` is the conversation
	 * the tab opens on (`undefined`: a new conversation, so the panel starts on
	 * the welcome screen with the local history).
	 */
	createPanel: (taskId: string | undefined) => vscode.WebviewPanel
	/**
	 * A conversation's tab became the active editor: the host's task view (the
	 * sidebar, and what paired remote devices mirror) follows it.
	 */
	onActivate?: (taskId: string) => void
}

/** One conversation's editor tab, and what is known about it. */
interface ConversationTab {
	panel: vscode.WebviewPanel
	/** The conversation the tab shows, once it is known. */
	taskId: string | undefined
	/**
	 * The conversation the tab must open as soon as its webview has minted a view
	 * id: a tab opened for a specific conversation (from a command, or restored by
	 * VS Code after a window reload) knows its conversation before its webview
	 * speaks, and the view can only be bound once the webview has named itself.
	 */
	pendingTaskId: string | undefined
	/** The view id the panel's webview minted (see src/sdk/SdkController.runInView). */
	viewId: string | undefined
}

/**
 * The window's conversation tabs: one VS Code editor tab per open conversation.
 *
 * VS Code owns the tab bar — dragging to another editor group, Ctrl+Tab,
 * reopening a closed editor, restoring tabs after a reload — so this only keeps
 * the bookkeeping the host needs: which panel shows which conversation, what the
 * tab is called, and which conversation a panel must open when its webview comes
 * up.
 */
export class ConversationTabs {
	private readonly tabs = new Map<vscode.WebviewPanel, ConversationTab>()

	constructor(private readonly options: ConversationTabsOptions) {}

	/**
	 * Opens a conversation in its own editor tab, or reveals the tab it already
	 * has. `taskId` undefined opens a new conversation tab: the panel starts on
	 * the welcome screen, where the local conversations can be picked from.
	 */
	open(taskId?: string): vscode.WebviewPanel {
		const existing = taskId ? this.panelForTask(taskId) : undefined
		if (existing) {
			existing.reveal()
			return existing
		}
		return this.track(this.options.createPanel(taskId), taskId)
	}

	/**
	 * Takes over a panel VS Code restored after a window reload, with the
	 * conversation it was showing.
	 */
	adopt(panel: vscode.WebviewPanel, taskId: string | undefined): void {
		this.track(panel, taskId)
	}

	/** The tab showing a conversation, if one is open. */
	panelForTask(taskId: string): vscode.WebviewPanel | undefined {
		for (const tab of this.tabs.values()) {
			if (tab.taskId === taskId) {
				return tab.panel
			}
		}
		return undefined
	}

	/** The tab a webview belongs to. */
	panelForWebview(webview: vscode.Webview): vscode.WebviewPanel | undefined {
		for (const tab of this.tabs.values()) {
			if (tab.panel.webview === webview) {
				return tab.panel
			}
		}
		return undefined
	}

	/** The conversation a tab shows, once its webview has said so. */
	taskIdFor(panel: vscode.WebviewPanel): string | undefined {
		return this.tabs.get(panel)?.taskId
	}

	/** The view id a tab's webview minted, for releasing the view when it closes. */
	viewIdFor(panel: vscode.WebviewPanel): string | undefined {
		return this.tabs.get(panel)?.viewId
	}

	/**
	 * Records the conversation a tab shows. It changes when a new conversation
	 * tab opens one from the welcome screen's history, or starts a new one.
	 */
	bind(panel: vscode.WebviewPanel, taskId: string | undefined): void {
		const tab = this.tabs.get(panel)
		if (!tab) {
			return
		}
		if (!taskId && tab.pendingTaskId) {
			// The tab was opened for a conversation its webview has not been given
			// yet: what it renders before that cannot speak for the tab.
			return
		}
		const changed = tab.taskId !== taskId
		tab.taskId = taskId
		if (taskId) {
			tab.pendingTaskId = undefined
		}
		// A conversation picked in a tab that is already the active editor is
		// still a change of what the user is looking at.
		if (changed && taskId && panel.active) {
			this.options.onActivate?.(taskId)
		}
	}

	/**
	 * The conversation a tab must open now that its webview has minted a view id.
	 * Returned once: the binding happens a single time, on the webview's first
	 * request.
	 */
	takePendingTask(panel: vscode.WebviewPanel, viewId: string | undefined): string | undefined {
		const tab = this.tabs.get(panel)
		if (!tab || !viewId) {
			return undefined
		}
		tab.viewId = viewId
		const pending = tab.pendingTaskId
		tab.pendingTaskId = undefined
		return pending
	}

	/** Names a tab after its conversation. */
	setTitle(panel: vscode.WebviewPanel, title: string | undefined): void {
		const next = conversationTabTitle(title)
		if (panel.title !== next) {
			panel.title = next
		}
	}

	private track(panel: vscode.WebviewPanel, taskId: string | undefined): vscode.WebviewPanel {
		this.tabs.set(panel, { panel, taskId, pendingTaskId: taskId, viewId: undefined })
		this.setTitle(panel, undefined)
		panel.onDidDispose(() => {
			this.tabs.delete(panel)
		})
		panel.onDidChangeViewState(() => {
			const tab = this.tabs.get(panel)
			if (panel.active && tab?.taskId) {
				this.options.onActivate?.(tab.taskId)
			}
		})
		return panel
	}
}
