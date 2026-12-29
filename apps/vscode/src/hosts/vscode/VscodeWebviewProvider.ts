import path from "node:path"
import { sendShowWebviewEvent } from "@core/controller/ui/subscribeToShowWebview"
import { WebviewProvider } from "@core/webview"
import * as vscode from "vscode"
import { handleGrpcRequest, handleGrpcRequestCancel } from "@/core/controller/grpc-handler"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import { telemetryService } from "@/services/telemetry"
import type { ExtensionMessage } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import { HostCommands, WebviewMessage } from "@/shared/WebviewMessage"
import { ConversationTabs, conversationTabTitle } from "./conversation-tabs"

/*
https://github.com/microsoft/vscode-webview-ui-toolkit-samples/blob/main/default/weather-webview/src/providers/WeatherViewProvider.ts
https://github.com/KumarVariable/vscode-extension-sidebar-html/blob/master/src/customSidebarViewProvider.ts
*/

export class VscodeWebviewProvider extends WebviewProvider implements vscode.WebviewViewProvider {
	// Used in package.json as the view's id. This value cannot be changed due to how vscode caches
	// views based on their id, and updating the id would break existing instances of the extension.
	public static readonly SIDEBAR_ID = ExtensionRegistryInfo.views.Sidebar
	/** The webview view type of a conversation's editor tab (see package.json `views`/serializer). */
	public static readonly EDITOR_PANEL_VIEW_TYPE = ExtensionRegistryInfo.views.EditorPanel

	private webview?: vscode.WebviewView
	private disposables: vscode.Disposable[] = []
	private hasResolvedView = false
	/**
	 * The window's conversation tabs: one VS Code editor tab per open
	 * conversation. VS Code owns the tab bar; this is the host's bookkeeping.
	 */
	private readonly conversationTabs = new ConversationTabs({
		createPanel: (taskId) => this.createConversationPanel(taskId),
		// The conversation the user is looking at is the one the host's task view
		// (the sidebar, and what paired remote devices mirror) shows.
		onActivate: (taskId) => this.controller.followConversation(taskId),
	})
	/** While set, the HTML helpers resolve resources against this webview instead of the sidebar's. */
	private resourceTarget?: vscode.Webview

	override getWebviewUrl(path: string) {
		const target = this.resourceTarget ?? this.webview?.webview
		if (!target) {
			throw new Error("Webview not initialized")
		}
		const uri = target.asWebviewUri(vscode.Uri.file(path))
		return uri.toString()
	}

	override getCspSource() {
		const target = this.resourceTarget ?? this.webview?.webview
		if (!target) {
			throw new Error("Webview not initialized")
		}
		return target.cspSource
	}

	override isVisible() {
		return this.webview?.visible || false
	}

	public getWebview(): vscode.WebviewView | undefined {
		return this.webview
	}

	/**
	 * Initializes and sets up the webview when it's first created.
	 *
	 * @param webviewView - The sidebar webview view instance to be resolved
	 * @returns A promise that resolves when the webview has been fully initialized
	 */
	public async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
		// A newer view supersedes any previous one (VS Code re-resolves this same
		// provider when the view is moved between sidebars). Release the previous
		// view's listeners up front in case its onDidDispose fired late or not at all.
		this.disposeView()
		this.webview = webviewView

		webviewView.webview.options = {
			// Allow scripts in the webview
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(HostProvider.get().extensionFsPath)],
		}

		webviewView.webview.html =
			this.context.extensionMode === vscode.ExtensionMode.Development
				? await this.getHMRHtmlContent()
				: this.getHtmlContent()

		// Sets up an event listener to listen for messages passed from the webview view context
		// and executes code based on the message that is received
		this.setWebviewMessageListener(webviewView.webview)
		telemetryService.capturePanelOpened("sidebar_resolved")

		// Logs show up in bottom panel > Debug Console
		//Logger.log("registering listener")

		// Listen for when the sidebar becomes visible
		// https://github.com/microsoft/vscode-discussions/discussions/840

		// onDidChangeVisibility is only available on the sidebar webview
		// Otherwise WebviewView and WebviewPanel have all the same properties except for this visibility listener
		// WebviewPanel is not currently used in the extension
		webviewView.onDidChangeVisibility(
			async () => {
				if (this.webview?.visible) {
					telemetryService.capturePanelOpened("sidebar_visible")
					// View becoming visible should not steal editor focus.
					await sendShowWebviewEvent(true)
				}
			},
			null,
			this.disposables,
		)

		// Listen for when the view is disposed. This happens when the user moves the
		// view between the primary and secondary sidebars: VS Code destroys the old
		// WebviewView and calls resolveWebviewView again on this same provider with a
		// new one. Only release view-scoped resources here — the controller must stay
		// alive so the re-resolved view keeps working. The controller is disposed on
		// extension deactivation (tearDown -> WebviewProvider.disposeAllInstances).
		webviewView.onDidDispose(
			() => {
				// resolveWebviewView awaits HTML generation, so an old view's dispose
				// event can arrive after a newer view has already been resolved. Only
				// tear down if this view is still the active one.
				if (this.webview === webviewView) {
					this.disposeView()
				}
			},
			null,
			this.disposables,
		)

		// Clear stale task state only when the view first loads after activation.
		// Re-resolves (e.g. the view moved between sidebars) must not terminate an
		// active task.
		if (!this.hasResolvedView) {
			this.hasResolvedView = true
			this.controller.clearTask()
		}

		Logger.log("[VscodeWebviewProvider] Webview view resolved")

		// Title setting logic removed to allow VSCode to use the container title primarily.
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * IMPORTANT: When passing methods as callbacks in JavaScript/TypeScript, the method's
	 * 'this' context can be lost. This happens because the method is passed as a
	 * standalone function reference, detached from its original object.
	 *
	 * The Problem:
	 * Doing: webview.onDidReceiveMessage(this.controller.handleWebviewMessage)
	 * Would cause 'this' inside handleWebviewMessage to be undefined or wrong,
	 * leading to "TypeError: this.setUserInfo is not a function"
	 *
	 * The Solution:
	 * We wrap the method call in an arrow function, which:
	 * 1. Preserves the lexical scope's 'this' binding
	 * 2. Ensures handleWebviewMessage is called as a method on the controller instance
	 * 3. Maintains access to all controller methods and properties
	 *
	 * Alternative solutions could use .bind() or making handleWebviewMessage an arrow
	 * function property, but this approach is clean and explicit.
	 *
	 * @param webview The webview instance to attach the message listener to
	 */
	private setWebviewMessageListener(webview: vscode.Webview) {
		webview.onDidReceiveMessage(
			(message) => {
				this.handleWebviewMessage(message)
			},
			null,
			this.disposables,
		)
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * @param webview A reference to the extension webview
	 */
	async handleWebviewMessage(message: WebviewMessage, source?: vscode.Webview) {
		// A panel's responses go back to that panel only; the sidebar's go to the sidebar.
		const postMessageToWebview = (response: ExtensionMessage) =>
			source ? source.postMessage(response) : this.postMessageToWebview(response)

		switch (message.type) {
			case "grpc_request": {
				if (message.grpc_request) {
					// The sidebar is the default view: the host's focused conversation —
					// what host-side code (commands, the remote bridge) and every paired
					// remote device read. The webview mints a view id for every window so
					// an editor-tab panel can own its conversation, so the sidebar's own
					// id is dropped here; keeping it would leave the default view with no
					// conversation at all, which is what blanked paired remote devices
					// (see src/remote/view.ts).
					const request = source ? message.grpc_request : { ...message.grpc_request, view_id: undefined }
					if (source) {
						await this.bindConversationTab(source, request.view_id)
					}
					await handleGrpcRequest(this.controller, postMessageToWebview, request)
				}
				break
			}
			case "grpc_request_cancel": {
				if (message.grpc_request_cancel) {
					await handleGrpcRequestCancel(postMessageToWebview, message.grpc_request_cancel)
				}
				break
			}
			case "host_command": {
				await this.handleHostCommand(message.command, message.taskId)
				break
			}
			case "tab_info": {
				// A conversation tab's webview names the conversation it is showing and
				// what it is called, so the editor tab carries the conversation's title
				// (and the host knows which conversation each tab holds).
				const panel = source ? this.conversationTabs.panelForWebview(source) : undefined
				if (panel) {
					this.conversationTabs.bind(panel, message.taskId)
					this.conversationTabs.setTitle(panel, message.title)
				}
				break
			}
			default: {
				Logger.error("Received unhandled WebviewMessage type:", JSON.stringify(message))
			}
		}
	}

	/**
	 * A conversation tab's webview spoke for the first time: the view id it minted
	 * is now known, so the view can be bound to the conversation the tab was
	 * opened for. It cannot be bound any earlier — the id is the webview's own,
	 * and until it arrives the host has nothing to bind.
	 */
	private async bindConversationTab(webview: vscode.Webview, viewId: string | undefined): Promise<void> {
		const panel = this.conversationTabs.panelForWebview(webview)
		if (!panel || !viewId) {
			return
		}
		const taskId = this.conversationTabs.takePendingTask(panel, viewId)
		if (!taskId) {
			return
		}
		try {
			await this.controller.runInView(viewId, () => this.controller.focusTask(taskId))
		} catch (error) {
			Logger.error(`[VscodeWebviewProvider] Could not open conversation ${taskId} in its tab:`, error)
		}
	}

	/**
	 * Runs a host-side command requested by the webview. Only commands declared in
	 * `HostCommands` are accepted, so a compromised webview cannot execute arbitrary
	 * VS Code commands.
	 */
	private async handleHostCommand(command: string | undefined, taskId?: string): Promise<void> {
		const allowed = new Set<string>(Object.values(HostCommands))
		if (!command || !allowed.has(command)) {
			Logger.error("Rejected unknown host command from webview:", String(command))
			return
		}
		// `taskId` is the conversation the command acts on, when the webview named
		// one (see HostCommands.OpenConversationInEditorTab); a command that takes
		// no argument ignores it.
		await vscode.commands.executeCommand(command, taskId)
	}

	/**
	 * Sends a message from the extension to the webview.
	 *
	 * @param message - The message to send to the webview
	 * @returns A thenable that resolves to a boolean indicating success, or undefined if the webview is not available
	 */
	private async postMessageToWebview(message: ExtensionMessage): Promise<boolean | undefined> {
		return this.webview?.webview.postMessage(message)
	}

	/**
	 * Opens a new conversation tab: a conversation of its own, starting on the
	 * welcome screen with the local conversations to pick from.
	 */
	public async openInEditorTab(): Promise<vscode.WebviewPanel> {
		return this.conversationTabs.open(undefined)
	}

	/**
	 * Opens a conversation in its own editor tab — the tab it already has is
	 * revealed instead of opening a second one. Its title is the conversation's.
	 */
	public async openConversationInEditorTab(taskId: string): Promise<vscode.WebviewPanel> {
		return this.conversationTabs.open(taskId)
	}

	/**
	 * Lets VS Code reopen the conversation tabs a window was closed with: it calls
	 * this with the panel it recreated and the state the webview saved
	 * (`vscode.setState({ taskId })`, see the webview's tab info).
	 */
	public registerConversationTabRestore(disposables: vscode.Disposable[]): void {
		disposables.push(
			vscode.window.registerWebviewPanelSerializer(VscodeWebviewProvider.EDITOR_PANEL_VIEW_TYPE, {
				deserializeWebviewPanel: async (panel: vscode.WebviewPanel, state: unknown) => {
					const saved = state as { taskId?: unknown; title?: unknown } | undefined
					const taskId = typeof saved?.taskId === "string" ? saved.taskId : undefined
					this.configureConversationPanel(panel, taskId)
					this.conversationTabs.adopt(panel, taskId)
					// The tab comes back with the name it had, before its webview speaks.
					this.conversationTabs.setTitle(panel, typeof saved?.title === "string" ? saved.title : undefined)
				},
			}),
		)
	}

	/** Creates the panel for a conversation tab. */
	private createConversationPanel(taskId: string | undefined): vscode.WebviewPanel {
		const panel = vscode.window.createWebviewPanel(
			VscodeWebviewProvider.EDITOR_PANEL_VIEW_TYPE,
			conversationTabTitle(undefined),
			{ viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
			{
				enableScripts: true,
				localResourceRoots: [vscode.Uri.file(HostProvider.get().extensionFsPath)],
				retainContextWhenHidden: true,
			},
		)
		this.configureConversationPanel(panel, taskId)
		telemetryService.capturePanelOpened("editor_tab")
		return panel
	}

	/**
	 * Wires a panel up as a view of its own: its HTML, the messages it sends, and
	 * the release of its view when the tab closes. Shared by a tab this window
	 * created and one VS Code restored.
	 */
	private configureConversationPanel(panel: vscode.WebviewPanel, taskId: string | undefined): void {
		panel.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(HostProvider.get().extensionFsPath)],
		}
		const iconPath = vscode.Uri.file(path.join(HostProvider.get().extensionFsPath, "assets", "icons", "clemlab-code.png"))
		panel.iconPath = { light: iconPath, dark: iconPath }
		panel.title = conversationTabTitle(undefined)
		panel.webview.html = this.htmlFor(panel.webview)
		const panelDisposables: vscode.Disposable[] = []
		panel.webview.onDidReceiveMessage(
			(message) => {
				void this.handleWebviewMessage(message, panel.webview)
			},
			null,
			panelDisposables,
		)
		panel.onDidDispose(() => {
			const viewId = this.conversationTabs.viewIdFor(panel)
			const conversation = taskId ?? this.conversationTabs.taskIdFor(panel)
			while (panelDisposables.length) {
				panelDisposables.pop()?.dispose()
			}
			if (viewId) {
				this.controller.releaseView(viewId)
			}
			if (conversation) {
				// The tab is the conversation: closing it closes the conversation,
				// which ends its session and clears it from the host's task view.
				void this.controller.closeTask(conversation).catch((error) => {
					Logger.error(`[VscodeWebviewProvider] Could not close conversation ${conversation}:`, error)
				})
			}
		})
	}

	/** Renders the webview HTML with its resources resolved against `webview`. */
	private htmlFor(webview: vscode.Webview): string {
		this.resourceTarget = webview
		try {
			return this.getHtmlContent()
		} finally {
			this.resourceTarget = undefined
		}
	}

	/**
	 * Releases resources tied to the current WebviewView without tearing down the
	 * controller, so this provider can be re-resolved with a new WebviewView (e.g.
	 * when the user moves the view to the other sidebar).
	 */
	private disposeView() {
		// WebviewView doesn't have a dispose method, it's managed by VSCode
		// We just need to clean up our disposables
		while (this.disposables.length) {
			const x = this.disposables.pop()
			if (x) {
				x.dispose()
			}
		}
		this.webview = undefined
	}

	override async dispose() {
		this.disposeView()
		await super.dispose()
	}
}
