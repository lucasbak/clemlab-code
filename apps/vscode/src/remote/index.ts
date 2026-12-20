import os from "node:os"
import path from "node:path"
import * as vscode from "vscode"
import { getRequestRegistry, handleGrpcRequest, handleGrpcRequestCancel } from "@/core/controller/grpc-handler"
import type { Controller } from "@/core/controller/index"
import { sendStateUpdate } from "@/core/controller/state/subscribeToState"
import { StateManager } from "@/core/storage/StateManager"
import { ExtensionRegistryInfo } from "@/registry"
import { Logger } from "@/shared/services/Logger"
import { HostCommands } from "@/shared/WebviewMessage"
import { RemoteAuditLog } from "./audit"
import { DeviceStore, PAIRING_TTL_MS, PairingManager } from "./auth"
import { PairPanel } from "./pair-panel"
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
		serverVersion: ExtensionRegistryInfo.version,
		onStatusChanged: () => {
			updateStatusBar()
			pushRemoteControlState()
		},
		// Uploaded files live next to the extension's other state so they survive
		// temp-dir cleanup and are easy to find from the host machine.
		uploadsDir: path.join(context.globalStorageUri.fsPath, "remote-uploads"),
	})

	let arming = false
	let lastArmError: string | undefined

	function updateStatusBar(): void {
		const status = bridge.getStatus()
		// Published in `ExtensionState.remoteControl` for the chat webview's chip.
		setRemoteControlStatus({
			armed: status.running,
			port: status.port ?? readConfig(context.extensionUri.fsPath).port,
			connectedDevices: status.connectedDevices,
		})
		if (status.running) {
			statusBar.text = `$(broadcast) Remote: ARMED :${status.port}`
			statusBar.tooltip = `Clemlab Code remote control is ARMED on ${status.host}:${status.port} (${status.connectedDevices} device(s) connected). Click for status.`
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
		options: { interactive: boolean; onProgress?: (message: string) => void },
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
			setArmed(true)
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

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Start, async () => {
			const config = readConfig(context.extensionUri.fsPath)
			const status = bridge.getStatus()
			if (status.running && status.host === config.host && status.port === config.port) {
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
