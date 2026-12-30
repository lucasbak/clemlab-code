import os from "node:os"
import path from "node:path"
import * as vscode from "vscode"
import { getRequestRegistry, handleGrpcRequest, handleGrpcRequestCancel } from "@/core/controller/grpc-handler"
import type { Controller } from "@/core/controller/index"
import { addStateUpdateListener, sendStateUpdate } from "@/core/controller/state/subscribeToState"
import { StateManager } from "@/core/storage/StateManager"
import { sendPlatformNotify } from "@/platform/notify"
import { ExtensionRegistryInfo } from "@/registry"
import { Logger } from "@/shared/services/Logger"
import { HostCommands } from "@/shared/WebviewMessage"
import { RemoteAuditLog } from "./audit"
import { DeviceStore, PAIRING_TTL_MS, PairingManager } from "./auth"
import { setRemoteControlExposure } from "./exposure"
import { RemoteNotifier, snapshotFromState } from "./notifier"
import { PairPanel } from "./pair-panel"
import { PushService } from "./push"
import { RemoteBridge, type RemoteBridgeConfig } from "./server"
import { setRemoteControlStatus } from "./status"

const CONFIG_SECTION = "clemlab-code.remote"

/** Command ids; keep in sync with `contributes.commands` in package.json. */
export const RemoteCommandIds = {
	Start: `${ExtensionRegistryInfo.name}.remote.start`,
	Stop: `${ExtensionRegistryInfo.name}.remote.stop`,
	// Shared with the chat webview, which opens this panel from its Remote Control chip.
	Pair: HostCommands.RemotePair,
	Revoke: `${ExtensionRegistryInfo.name}.remote.revoke`,
	Status: `${ExtensionRegistryInfo.name}.remote.status`,
} as const

/** The bridge registered in this extension host, if any (used by `deactivate`). */
let activeBridge: RemoteBridge | undefined

/**
 * The bridge of this extension host, for the platform relay (P2a, ADR-0037).
 *
 * The relay serves platform clients through the same bridge a paired device
 * reaches on the HTTPS listener: same allowlist, same per-conversation
 * switches, same views. `undefined` before the remote control is registered
 * (and after it is disposed): a relay request then has nothing to serve.
 */
export function activeRemoteBridge(): RemoteBridge | undefined {
	return activeBridge
}

/**
 * Where attachments are stored on this machine — from a paired device (the
 * bridge's `/upload`) and from a platform client (the relay's upload frames,
 * P2b, ADR-0038). One directory, so the SDK reads both the same way.
 */
export function remoteUploadsDir(context: vscode.ExtensionContext): string {
	return path.join(context.globalStorageUri.fsPath, "remote-uploads")
}

/**
 * Stops the bridge so its listening socket is released before the extension host
 * exits. Awaited from `deactivate()`: on a window reload VS Code starts the new
 * host while the old one is still shutting down, and a lingering listener is what
 * made "Arm Remote Control" fail with EADDRINUSE until the old host was gone.
 */
export async function shutdownRemoteControl(): Promise<void> {
	await activeBridge?.stop()
}

/** True when the user armed the bridge and expects it to come back after a reload. */
function isArmed(): boolean {
	return StateManager.get().getGlobalStateKey("remoteBridgeArmed")
}

function setArmed(armed: boolean): void {
	StateManager.get().setGlobalState("remoteBridgeArmed", armed)
}

function expandHome(input: string): string {
	const trimmed = input.trim()
	if (!trimmed) {
		return ""
	}
	if (trimmed === "~") {
		return os.homedir()
	}
	if (trimmed.startsWith("~/")) {
		return path.join(os.homedir(), trimmed.slice(2))
	}
	return trimmed
}

/** Bridge config plus the optional public URL the pairing QR should point at. */
interface RemoteConfig extends RemoteBridgeConfig {
	publicUrl: string
}

function readConfig(extensionPath: string): RemoteConfig {
	const config = vscode.workspace.getConfiguration(CONFIG_SECTION)
	return {
		host: config.get<string>("host", "0.0.0.0"),
		port: config.get<number>("port", 8899),
		certPath: expandHome(config.get<string>("certPath", "")),
		keyPath: expandHome(config.get<string>("keyPath", "")),
		publicUrl: (config.get<string>("publicUrl", "") ?? "").trim(),
		uiDir: path.join(extensionPath, "remote-ui", "dist"),
	}
}

/**
 * The address the pairing QR points at: `clemlab-code.remote.publicUrl` when set
 * (e.g. https://builder22.clemlab.internal/chat behind Caddy), otherwise the
 * bridge's own host:port — with a wildcard bind address replaced by this
 * machine's host name, since a phone can never open https://0.0.0.0:8899/.
 */
function resolvePublicUrl(config: RemoteConfig): { url: string; guessed: boolean } {
	const configured = config.publicUrl.trim()
	if (configured) {
		return { url: configured, guessed: false }
	}
	const wildcard = config.host === "0.0.0.0" || config.host === "::" || config.host === ""
	const host = wildcard ? os.hostname() : config.host
	return { url: `https://${host}:${config.port}/`, guessed: true }
}

/**
 * Registers the opt-in remote control bridge. It is OFF by default: nothing
 * listens until the user runs "Remote: Arm Remote Control", and the status bar
 * shows an explicit ARMED badge while it does.
 */
export function registerRemoteControl(context: vscode.ExtensionContext, controller: Controller): vscode.Disposable[] {
	const devices = new DeviceStore(context.secrets)
	const pairing = new PairingManager(devices)
	const audit = new RemoteAuditLog(path.join(context.globalStorageUri.fsPath, "remote-audit.jsonl"))
	const push = new PushService({ devices, secrets: context.secrets })

	const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99)
	statusBar.command = RemoteCommandIds.Status

	const bridge = new RemoteBridge({
		getController: () => controller,
		dispatch: {
			handleGrpcRequest,
			handleGrpcRequestCancel,
			cancelRequest: (requestId: string) => getRequestRegistry().cancelRequest(requestId),
		},
		devices,
		pairing,
		audit,
		push,
		serverVersion: ExtensionRegistryInfo.version,
		onStatusChanged: () => {
			updateStatusBar()
			pushRemoteControlState()
		},
		// Uploaded files live next to the extension's other state so they survive
		// temp-dir cleanup and are easy to find from the host machine.
		uploadsDir: remoteUploadsDir(context),
	})

	let arming = false
	let lastArmError: string | undefined
	// True while the bridge is listening only because a conversation's
	// remote-control switch turned it on (not because the user armed it).
	let implicitlyArmed = false
	// The pairing panel is offered once per window, the first time a switch is
	// turned on with no device paired: sharing without a paired phone does nothing.
	let pairPrompted = false
	let lastSharedCount = 0

	/** How many conversations the user has switched on for remote devices. */
	function sharedConversationCount(): number {
		return controller.listOpenTasks().filter((tab) => tab.remote === true).length
	}

	function updateStatusBar(): void {
		const status = bridge.getStatus()
		const shared = sharedConversationCount()
		lastSharedCount = shared
		// Published in `ExtensionState.remoteControl` for the chat webview's chip.
		setRemoteControlStatus({
			armed: status.running,
			port: status.port ?? readConfig(context.extensionUri.fsPath).port,
			connectedDevices: status.connectedDevices,
		})
		if (status.running) {
			statusBar.text = `$(broadcast) Remote: ARMED :${status.port}${shared > 0 ? ` · ${shared} shared` : ""}`
			statusBar.tooltip = `Clemlab Code remote control is ARMED on ${status.host}:${status.port} (${status.connectedDevices} device(s) connected, ${shared} conversation(s) shared). Click for status.`
			statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground")
		} else if (arming) {
			const config = readConfig(context.extensionUri.fsPath)
			statusBar.text = `$(sync~spin) Remote: arming :${config.port}…`
			statusBar.tooltip = `Waiting for port ${config.port} to be released by the previous window…`
			statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground")
		} else {
			statusBar.text = "$(circle-slash) Remote: off"
			statusBar.tooltip = lastArmError
				? `Clemlab Code remote control is disarmed. Last arming failed: ${lastArmError}`
				: "Clemlab Code remote control is disarmed. Click for status."
			statusBar.backgroundColor = undefined
		}
		statusBar.show()
	}

	/**
	 * Rebuilds and pushes the state snapshot so the chat webview's Remote Control
	 * chip reflects arm/disarm and device connects without waiting for the next
	 * unrelated state change. Subscribers (webview and remote devices) coalesce
	 * bursts, so a reconnect storm collapses into one push.
	 */
	function pushRemoteControlState(): void {
		void controller
			.getStateToPostToWebview()
			.then((state) => sendStateUpdate(state))
			.catch((error) => {
				Logger.error(
					`[Remote] Failed to push state after a bridge change: ${error instanceof Error ? error.message : String(error)}`,
				)
			})
	}

	/**
	 * Arms the bridge. Retries for a while when the port is still bound (the previous
	 * extension host can take a few seconds to exit after a window reload) instead of
	 * failing immediately.
	 */
	async function armBridge(
		config: RemoteConfig,
		options: { interactive: boolean; persist?: boolean; onProgress?: (message: string) => void },
	): Promise<boolean> {
		try {
			await bridge.start(config, {
				onWaitingForPort: ({ port, attempt }) => {
					const message = `Waiting for port ${port} to be released (attempt ${attempt})…`
					Logger.info(`[Remote] ${message}`)
					options.onProgress?.(message)
				},
			})
			lastArmError = undefined
			// A bridge armed only by a conversation switch is not persisted as armed:
			// the switch itself is (SdkController restores shared conversations), and
			// the first restored conversation re-arms the bridge it needs.
			if (options.persist !== false) {
				setArmed(true)
			}
			updateStatusBar()
			if (options.interactive) {
				void vscode.window.showInformationMessage(
					`Clemlab Code remote control ARMED on ${resolvePublicUrl(config).url}. Use "Clemlab Code: Remote: Pair a Device" to pair a device.`,
				)
			}
			return true
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			lastArmError = message
			Logger.error(`[Remote] Failed to arm remote control: ${message}`)
			updateStatusBar()
			if (options.interactive) {
				void vscode.window.showErrorMessage(`Could not arm remote control: ${message}`)
			}
			return false
		}
	}

	updateStatusBar()
	const disposables: vscode.Disposable[] = [statusBar]

	// The conversation-level remote-control switches (TaskService.setTaskRemoteControl
	// → SdkController.setRemoteControlEnabled) arm the bridge through this handle:
	// turning a conversation's switch on starts the listener when nothing is
	// listening, and turning off the last shared conversation releases a listener
	// that only the switches had started.
	setRemoteControlExposure({
		ensureArmed: async () => {
			if (bridge.getStatus().running) {
				return { armed: true }
			}
			implicitlyArmed = true
			const ok = await armBridge(readConfig(context.extensionUri.fsPath), { interactive: false, persist: false })
			if (!ok) {
				implicitlyArmed = false
				return { armed: false, error: lastArmError }
			}
			// Sharing with no device paired reaches nobody, so offer the pairing
			// panel straight away (once per window; the chip keeps its QR button).
			if (!pairPrompted && (await devices.list()).length === 0) {
				pairPrompted = true
				void vscode.commands.executeCommand(RemoteCommandIds.Pair)
			}
			return { armed: true }
		},
		releaseWhenUnused: async () => {
			if (!implicitlyArmed) {
				return
			}
			implicitlyArmed = false
			await bridge.stop()
			pairing.cancel()
			lastArmError = undefined
			updateStatusBar()
		},
	})
	disposables.push({ dispose: () => setRemoteControlExposure(undefined) })

	// Task-finished / needs-input notifications. Every open conversation — focused
	// or background — feeds the notifier from its own runtime (onSessionEvent), so
	// a shared tab that finishes while another tab is focused still notifies; each
	// conversation is tracked under its own id. Notifications fan out to every
	// device that enabled Web Push.
	const notifier = new RemoteNotifier({
		send: async (event) => {
			// Push only for conversations the user shared with remote devices:
			// notifications carry the task title and the last assistant line.
			if (!controller.isRemoteControlEnabled(event.taskId)) {
				return
			}
			const config = vscode.workspace.getConfiguration(CONFIG_SECTION)
			const enabled =
				event.kind === "completed"
					? config.get<boolean>("notifyOnComplete", true)
					: config.get<boolean>("notifyOnAsk", true)
			if (!enabled) {
				return
			}
			const delivered = await push.sendToAll({
				title: event.title,
				body: event.body,
				tag: event.taskId ? `task-${event.taskId}` : undefined,
				url: "/chat",
			})
			if (delivered > 0) {
				Logger.info(`[Remote] Notification "${event.title}" delivered to ${delivered} device(s)`)
			}
			// Platform clients (P2b, ADR-0039): the platform holds their VAPID key and subscriptions, so it is the
			// one that encrypts and posts. Offline or not signed in, the frame is simply not sent.
			sendPlatformNotify({
				kind: event.kind,
				title: event.title,
				body: event.body,
				tag: event.taskId ? `task-${event.taskId}` : undefined,
				chatRef: event.taskId,
			})
		},
		isSuppressed: () => bridge.isClientVisible(),
	})
	disposables.push(
		{ dispose: () => notifier.dispose() },
		{
			dispose: addStateUpdateListener((state) => {
				// A closed tab is gone for good: drop what the notifier held for it.
				notifier.prune((state.openTasks ?? []).map((tab) => tab.id))
				// A conversation switch can flip without the bridge changing state
				// (another conversation is still shared), so the shared count in the
				// status bar is refreshed from the pushes the webview already gets.
				if (sharedConversationCount() !== lastSharedCount) {
					updateStatusBar()
				}
			}),
		},
		{
			// Per-conversation notifications: every open tab, focused or background,
			// reports its own transcript and turn phase. Only shared conversations
			// notify (the send hook re-checks the switch as well).
			dispose: controller.onSessionEvent((_messages, event) => {
				const taskId = event.payload.sessionId
				if (!controller.isRemoteControlEnabled(taskId)) {
					return
				}
				const live = controller.conversationState(taskId)
				if (!live) {
					return
				}
				notifier.observe(
					snapshotFromState({
						currentTaskItem: { id: taskId, task: live.title },
						clineMessages: live.messages,
						turnState: { phase: live.phase },
					}),
				)
			}),
		},
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Start, async () => {
			const config = readConfig(context.extensionUri.fsPath)
			const status = bridge.getStatus()
			if (status.running && status.host === config.host && status.port === config.port) {
				implicitlyArmed = false
				setArmed(true)
				void vscode.window.showInformationMessage(
					`Clemlab Code remote control is already ARMED on ${resolvePublicUrl(config).url}.`,
				)
				return
			}
			arming = true
			updateStatusBar()
			try {
				await vscode.window.withProgress(
					{ location: vscode.ProgressLocation.Notification, title: "Arming remote control…" },
					async (progress) => {
						// An explicit arm is the user's: turning every conversation's
						// switch off later must not disarm it.
						implicitlyArmed = false
						await armBridge(config, {
							interactive: true,
							onProgress: (message) => progress.report({ message }),
						})
					},
				)
			} finally {
				arming = false
				updateStatusBar()
			}
		}),
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Stop, async () => {
			implicitlyArmed = false
			setArmed(false)
			await bridge.stop()
			pairing.cancel()
			lastArmError = undefined
			updateStatusBar()
			void vscode.window.showInformationMessage("Clemlab Code remote control disarmed.")
		}),
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Pair, async () => {
			const config = readConfig(context.extensionUri.fsPath)
			const status = bridge.getStatus()
			if (!status.running) {
				void vscode.window.showWarningMessage("Arm remote control first: 'Clemlab Code: Remote: Arm Remote Control'.")
				return
			}
			const { url, guessed } = resolvePublicUrl(config)
			PairPanel.show(
				{
					pairing,
					onCodeIssued: async ({ code, expiresAt }) => {
						await audit.write("pair_code_issued", { expiresAt: new Date(expiresAt).toISOString() })
						// Keep the clipboard copy: it is the fastest path when the phone is
						// already on the pairing page and only needs the six digits.
						await vscode.env.clipboard.writeText(code)
					},
				},
				{ publicUrl: url, deviceName: os.hostname(), publicUrlGuessed: guessed },
			)
			const minutes = Math.max(1, Math.round(PAIRING_TTL_MS / 60000))
			void vscode.window.showInformationMessage(
				`Pairing code copied to clipboard. Scan the QR code in the panel, or open ${url} and enter the code (single use, valid ${minutes} min).`,
			)
		}),
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Revoke, async () => {
			const list = await devices.list()
			if (list.length === 0) {
				void vscode.window.showInformationMessage("No paired remote devices.")
				return
			}
			const picked = await vscode.window.showQuickPick(
				list.map((device) => ({
					label: device.name,
					description: `paired ${new Date(device.createdAt).toLocaleString()}${
						device.lastSeenAt ? ` · last seen ${new Date(device.lastSeenAt).toLocaleString()}` : ""
					}`,
					deviceId: device.id,
				})),
				{ placeHolder: "Select a device to revoke" },
			)
			if (!picked) {
				return
			}
			await devices.revoke(picked.deviceId)
			await audit.write("revoke", { deviceId: picked.deviceId, deviceName: picked.label })
			void vscode.window.showInformationMessage(`Revoked remote device "${picked.label}".`)
		}),
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Status, async () => {
			const status = bridge.getStatus()
			const list = await devices.list()
			const bridgeState = status.running
				? `ARMED on https://${status.host}:${status.port}`
				: arming
					? "arming (waiting for the port to be released)"
					: "disarmed"
			const lines = [
				`Remote bridge: ${bridgeState}`,
				`Shared conversations: ${sharedConversationCount()}`,
				`Connected devices: ${status.connectedDevices}`,
				`Paired devices: ${list.length > 0 ? list.map((device) => device.name).join(", ") : "none"}`,
				`Audit log: ${audit.filePath}`,
			]
			void vscode.window.showInformationMessage(lines.join("\n"))
		}),
	)

	// Never leave a listener behind when the extension host shuts down.
	activeBridge = bridge
	disposables.push({
		dispose: () => {
			if (activeBridge === bridge) {
				activeBridge = undefined
			}
			void bridge.stop()
		},
	})

	// Re-arm automatically after a window reload / extension host restart if the user
	// had it armed. `start()` retries while the previous host is still releasing the
	// port, so the bridge comes back on its own instead of needing a manual re-arm.
	if (isArmed()) {
		arming = true
		updateStatusBar()
		void armBridge(readConfig(context.extensionUri.fsPath), { interactive: false }).finally(() => {
			arming = false
			updateStatusBar()
		})
	}

	updateStatusBar()
	return disposables
}
