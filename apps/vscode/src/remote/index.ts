import os from "node:os"
import path from "node:path"
import * as vscode from "vscode"
import { getRequestRegistry, handleGrpcRequest, handleGrpcRequestCancel } from "@/core/controller/grpc-handler"
import type { Controller } from "@/core/controller/index"
import { ExtensionRegistryInfo } from "@/registry"
import { Logger } from "@/shared/services/Logger"
import { RemoteAuditLog } from "./audit"
import { DeviceStore, PairingManager } from "./auth"
import { RemoteBridge, type RemoteBridgeConfig } from "./server"

const CONFIG_SECTION = "clemlab-code.remote"

/** Command ids; keep in sync with `contributes.commands` in package.json. */
export const RemoteCommandIds = {
	Start: `${ExtensionRegistryInfo.name}.remote.start`,
	Stop: `${ExtensionRegistryInfo.name}.remote.stop`,
	Pair: `${ExtensionRegistryInfo.name}.remote.pair`,
	Revoke: `${ExtensionRegistryInfo.name}.remote.revoke`,
	Status: `${ExtensionRegistryInfo.name}.remote.status`,
} as const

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

function readConfig(extensionPath: string): RemoteBridgeConfig {
	const config = vscode.workspace.getConfiguration(CONFIG_SECTION)
	return {
		host: config.get<string>("host", "0.0.0.0"),
		port: config.get<number>("port", 8899),
		certPath: expandHome(config.get<string>("certPath", "")),
		keyPath: expandHome(config.get<string>("keyPath", "")),
		uiDir: path.join(extensionPath, "remote-ui", "dist"),
	}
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
		onStatusChanged: () => updateStatusBar(),
	})

	function updateStatusBar(): void {
		const status = bridge.getStatus()
		if (status.running) {
			statusBar.text = `$(broadcast) Remote: ARMED :${status.port}`
			statusBar.tooltip = `Clemlab Code remote control is ARMED on ${status.host}:${status.port} (${status.connectedDevices} device(s) connected). Click for status.`
			statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground")
		} else {
			statusBar.text = "$(circle-slash) Remote: off"
			statusBar.tooltip = "Clemlab Code remote control is disarmed. Click for status."
			statusBar.backgroundColor = undefined
		}
		statusBar.show()
	}

	const disposables: vscode.Disposable[] = [statusBar]

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Start, async () => {
			try {
				const config = readConfig(context.extensionUri.fsPath)
				await bridge.start(config)
				updateStatusBar()
				void vscode.window.showInformationMessage(
					`Clemlab Code remote control ARMED on https://${config.host}:${config.port}. Use "Clemlab Code: Remote: Pair a Device" to pair a device.`,
				)
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				Logger.error(`[Remote] Failed to arm remote control: ${message}`)
				void vscode.window.showErrorMessage(`Could not arm remote control: ${message}`)
			}
		}),
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Stop, async () => {
			await bridge.stop()
			pairing.cancel()
			updateStatusBar()
			void vscode.window.showInformationMessage("Clemlab Code remote control disarmed.")
		}),
	)

	disposables.push(
		vscode.commands.registerCommand(RemoteCommandIds.Pair, async () => {
			const status = bridge.getStatus()
			if (!status.running) {
				void vscode.window.showWarningMessage("Arm remote control first: 'Clemlab Code: Remote: Arm Remote Control'.")
				return
			}
			const { code, expiresAt } = pairing.start()
			await vscode.env.clipboard.writeText(code)
			await audit.write("pair_code_issued", { expiresAt: new Date(expiresAt).toISOString() })
			const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60000))
			void vscode.window.showInformationMessage(
				`Pairing code ${code} (copied to clipboard, single use, valid ${minutes} min). Pairing endpoint: https://${status.host}:${status.port}/pair`,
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
			const lines = [
				`Remote bridge: ${status.running ? `ARMED on https://${status.host}:${status.port}` : "disarmed"}`,
				`Connected devices: ${status.connectedDevices}`,
				`Paired devices: ${list.length > 0 ? list.map((device) => device.name).join(", ") : "none"}`,
				`Audit log: ${audit.filePath}`,
			]
			void vscode.window.showInformationMessage(lines.join("\n"))
		}),
	)

	// Never leave a listener behind when the extension host shuts down.
	disposables.push({
		dispose: () => {
			void bridge.stop()
		},
	})

	updateStatusBar()
	return disposables
}
