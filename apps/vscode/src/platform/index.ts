import os from "node:os"
import * as vscode from "vscode"
import type { Controller } from "@/core/controller/index"
import { addStateUpdateListener } from "@/core/controller/state/subscribeToState"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import type { OpenTaskTab } from "@/shared/ExtensionMessage"
import { ShowMessageType } from "@/shared/proto/index.host"
import { Logger } from "@/shared/services/Logger"
import type { CodeSessionRegistration } from "./protocol"
import { CodeSessionClient, PlatformRefused } from "./sessions"
import { nodeSocket } from "./socket"
import { PlatformStore } from "./store"
import { CodeTunnel, type TunnelStatus } from "./tunnel"

const CONFIG_SECTION = "clemlab-code.platform"
const DEFAULT_URL = "https://builder22.clemlab.internal"

/** Command ids; keep in sync with `contributes.commands` in package.json. */
export const PlatformCommandIds = {
	Connect: `${ExtensionRegistryInfo.name}.platform.connect`,
	Disconnect: `${ExtensionRegistryInfo.name}.platform.disconnect`,
	Status: `${ExtensionRegistryInfo.name}.platform.status`,
} as const

function readBaseUrl(): string {
	return (vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>("url", "") ?? "").trim().replace(/\/+$/, "")
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/**
 * The platform side of the extension (P1a): the outbound tunnel that makes this
 * machine live on the platform, and the session registry that records the
 * conversations the extension hosts.
 *
 * Off until the platform URL is configured (`clemlab-code.platform.url`) and a
 * personal access token is stored (`clemlab.platform.token`, set by "Clemlab
 * Code: Platform: Connect" — the sign-in flow of ADR-0035 will write the same
 * secret). The agent loop and its tools stay on this machine; the platform holds
 * the registry and, from P1b, a mirror of the transcript.
 */
export function registerPlatformCode(context: vscode.ExtensionContext, controller: Controller): vscode.Disposable[] {
	const disposables: vscode.Disposable[] = []
	const store = new PlatformStore(context.secrets, context.globalState)
	let tunnel: CodeTunnel | undefined
	let client: CodeSessionClient | undefined
	let status: TunnelStatus = "offline"
	let lastError: string | undefined
	let syncTimer: ReturnType<typeof setTimeout> | undefined
	/** What was last accepted by the platform, per conversation: unchanged sessions are not re-posted. */
	const synced = new Map<string, string>()

	/** User-facing notices go through the host bridge, so they read the same in every host. */
	function notify(text: string): void {
		if (!HostProvider.isInitialized()) {
			Logger.info(`[Platform] ${text}`)
			return
		}
		void HostProvider.window.showMessage({ type: ShowMessageType.INFORMATION, message: text })
	}

	/** The window's workspace folder (a session records where its conversation is rooted). */
	async function workspacePath(): Promise<string> {
		if (!HostProvider.isInitialized()) {
			return os.homedir()
		}
		const { paths } = await HostProvider.workspace.getWorkspacePaths({})
		return paths[0] ?? os.homedir()
	}

	async function registration(tab: OpenTaskTab): Promise<CodeSessionRegistration> {
		return {
			chat_ref: tab.id,
			machine_id: store.machineId(),
			machine_label: os.hostname(),
			workspace: await workspacePath(),
			title: tab.title.slice(0, 500),
			status: "open",
			executor: "local",
		}
	}

	/** Registers every open conversation the platform does not have in this shape yet. */
	async function sync(): Promise<void> {
		if (!client || status !== "online") {
			return
		}
		const tabs = controller.listOpenTasks?.() ?? []
		for (const tab of tabs) {
			const body = await registration(tab)
			const key = JSON.stringify(body)
			if (synced.get(tab.id) === key) {
				continue
			}
			try {
				const saved = await client.register(body)
				synced.set(tab.id, key)
				Logger.info(`[Platform] session ${saved.chat_ref} registered (${saved.id})`)
			} catch (error) {
				Logger.error(`[Platform] could not register session ${tab.id}: ${message(error)}`)
				if (error instanceof PlatformRefused && error.status >= 400 && error.status < 500) {
					// a refused registration (dead token, scope, client) will not
					// succeed for the next conversation either: stop this round
					return
				}
			}
		}
	}

	function scheduleSync(): void {
		if (syncTimer) {
			return
		}
		syncTimer = setTimeout(() => {
			syncTimer = undefined
			void sync()
		}, 1_000)
	}

	function disconnect(): void {
		if (syncTimer) {
			clearTimeout(syncTimer)
			syncTimer = undefined
		}
		if (tunnel) {
			tunnel.onStatus = undefined
			tunnel.onRefused = undefined
			tunnel.stop()
			tunnel = undefined
		}
		client = undefined
		status = "offline"
		synced.clear()
	}

	/** Starts the tunnel with the stored URL and token; false when either is missing. */
	async function connect(): Promise<boolean> {
		const baseUrl = readBaseUrl()
		const token = await store.token()
		if (!baseUrl || !token) {
			return false
		}
		disconnect()
		lastError = undefined
		client = new CodeSessionClient(baseUrl, token)
		tunnel = new CodeTunnel(
			baseUrl,
			token,
			{
				machineId: store.machineId(),
				label: os.hostname(),
				platform: process.platform,
				version: ExtensionRegistryInfo.version,
			},
			nodeSocket,
		)
		tunnel.onStatus = (next) => {
			status = next
			Logger.info(`[Platform] tunnel ${next}`)
			if (next === "online") {
				scheduleSync()
			}
		}
		tunnel.onRefused = (code, reason) => {
			lastError = `refused by the platform (${code}${reason ? `: ${reason}` : ""})`
			Logger.warn(`[Platform] tunnel ${lastError}`)
		}
		tunnel.start()
		return true
	}

	async function promptForToken(): Promise<boolean> {
		// The host bridge's showInputBox cannot mask what the user types (the proto
		// carries no password flag) and a personal access token must not be echoed on
		// screen, so this one prompt uses the editor API directly. The ADR-0035
		// sign-in flow replaces it, and the bridge gains a password field if not.
		// biome-ignore lint/plugin: masked input is not available through the host bridge yet
		const answer = await vscode.window.showInputBox({
			title: "Clemlab Code: Platform token",
			prompt: "Personal access token with the code:use scope (dashboard → Access → Create token)",
			password: true,
			ignoreFocusOut: true,
			validateInput: (value) => (value.trim() ? undefined : "A token is required."),
		})
		if (!answer) {
			return false
		}
		await store.setToken(answer.trim())
		return true
	}

	async function promptForUrl(): Promise<boolean> {
		const answer = await HostProvider.window.showInputBox({
			title: "Clemlab Code: Platform URL",
			prompt: "Origin of the Clemlab platform, e.g. https://builder22.clemlab.internal",
			value: readBaseUrl() || DEFAULT_URL,
		})
		const url = answer.response?.trim()
		if (!url) {
			return false
		}
		if (!/^https?:\/\/[^\s/]+/i.test(url)) {
			notify(`"${url}" is not an http(s) origin.`)
			return false
		}
		await vscode.workspace
			.getConfiguration(CONFIG_SECTION)
			.update("url", url.replace(/\/+$/, ""), vscode.ConfigurationTarget.Global)
		return true
	}

	disposables.push(
		// Commands are entry points declared in package.json; the editor API is the only
		// way to register them (the remote bridge registers its own the same way).
		// biome-ignore lint/plugin: commands are registered with the editor API
		vscode.commands.registerCommand(PlatformCommandIds.Connect, async () => {
			if (!readBaseUrl() && !(await promptForUrl())) {
				return
			}
			if (!(await store.token()) && !(await promptForToken())) {
				return
			}
			const started = await connect()
			notify(
				started
					? `Clemlab Code is connecting to ${readBaseUrl()}.`
					: "Clemlab Code needs a platform URL and a token to connect.",
			)
		}),
	)

	disposables.push(
		// biome-ignore lint/plugin: commands are registered with the editor API
		vscode.commands.registerCommand(PlatformCommandIds.Disconnect, async () => {
			disconnect()
			await store.clearToken()
			notify("Clemlab Code is disconnected from the platform; the token was removed.")
		}),
	)

	disposables.push(
		// biome-ignore lint/plugin: commands are registered with the editor API
		vscode.commands.registerCommand(PlatformCommandIds.Status, () => {
			const lines = [
				`Platform: ${readBaseUrl() || "(no URL configured)"}`,
				`Tunnel: ${status}${status === "online" ? " (this machine is live)" : ""}`,
				`Sessions registered: ${synced.size}`,
			]
			if (lastError) {
				lines.push(`Last error: ${lastError}`)
			}
			notify(lines.join("\n"))
		}),
	)

	// Conversations appear, are renamed and disappear as the user works: the
	// state stream the webview and remote devices already receive carries the
	// open tabs, so registering follows it instead of polling.
	disposables.push({ dispose: addStateUpdateListener(() => scheduleSync()) })

	disposables.push({
		dispose: () => {
			disconnect()
		},
	})

	if (readBaseUrl()) {
		void store.token().then((token) => {
			if (token) {
				void connect()
			}
		})
	}

	return disposables
}
