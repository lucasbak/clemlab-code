import os from "node:os"
import * as vscode from "vscode"
import type { Controller } from "@/core/controller/index"
import { addStateUpdateListener } from "@/core/controller/state/subscribeToState"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import { activeRemoteBridge, remoteUploadsDir } from "@/remote/index"
import { storeUpload } from "@/remote/uploads"
import type { OpenTaskTab } from "@/shared/ExtensionMessage"
import { ShowMessageType } from "@/shared/proto/index.host"
import { Logger } from "@/shared/services/Logger"
import { openExternal } from "@/utils/env"
import { TranscriptMirror } from "./mirror"
import { setPlatformNotify } from "./notify"
import { CODE_SCOPE, type CodeSessionRegistration } from "./protocol"
import { PlatformRelay } from "./relay"
import { CodeSessionClient, PlatformRefused } from "./sessions"
import { SignInRefused, signIn } from "./signin"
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

/**
 * Whether this machine accepts platform clients (P2a, ADR-0037). Off by default:
 * the relay lets a browser or the app drive this machine's conversations, so the
 * user turns it on explicitly.
 */
function relayEnabled(): boolean {
	return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>("relay", false) === true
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
 * personal access token is stored (`clemlab.platform.token`, written by the
 * ADR-0035 sign-in behind "Clemlab Code: Platform: Connect"). The agent loop and
 * its tools stay on this machine; the platform holds the registry and, from P1b,
 * a mirror of the transcript.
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
	/** True while a registration round is in flight: a tick that lands meanwhile does nothing. */
	let syncing = false
	/** The tabs (`id` + `title`) the last complete round registered: an unchanged round costs no RPC. */
	let syncedShape = ""
	/** The transcript mirror (P1b): sends on the tunnel, resumes when it comes back. */
	const mirror = new TranscriptMirror({ send: (frame) => tunnel?.sendFrame(frame) ?? false })
	mirror.onRefused = (chatRef, reason) => Logger.warn(`[Platform] transcript of ${chatRef} refused: ${reason}`)
	/**
	 * The relay of UI frames (P2a, ADR-0037): a platform client (the dashboard's
	 * app, the macOS/iOS app) is carried down this tunnel into the same bridge a
	 * paired device reaches on the local listener. The platform has authenticated
	 * the human; the bridge still applies its allowlist and per-conversation
	 * switches. Off unless the user turned `clemlab-code.platform.relay` on.
	 */
	const relay = new PlatformRelay({
		send: (frame) => tunnel?.sendFrame(frame) ?? false,
		// Bridge frames (state snapshots, transcript pages, streaming partials) are already
		// serialized: they go out untouched, and the tunnel's backlog is the pipe's backlog.
		sendRaw: (json) => tunnel?.sendRaw(json) ?? false,
		bufferedAmount: () => tunnel?.bufferedAmount() ?? 0,
		enabled: () => relayEnabled(),
		open: (socket, client) => {
			const bridge = activeRemoteBridge()
			if (!bridge) {
				throw new Error("the remote bridge is not registered in this window")
			}
			bridge.openRelaySession(socket, client)
			Logger.info(`[Platform] relay session ${socket.connId} opened for ${client.clientName} (${client.clientId})`)
		},
		// Attachments (P2b, ADR-0038): the platform carries the bytes down the tunnel; the file is stored exactly
		// where a paired device's upload lands, so the SDK reads both the same way.
		store: (name, mime, body) => storeUpload({ dir: remoteUploadsDir(context), name, body, mime }),
	})

	// Notifications for platform clients (P2b, ADR-0039): the remote notifier hands each one to the platform, which
	// encrypts and posts it to the browsers the human subscribed. Offline, the frame is simply not sent.
	setPlatformNotify(
		(event) =>
			tunnel?.sendFrame({
				type: "notify",
				kind: event.kind,
				title: event.title,
				body: event.body,
				...(event.tag ? { tag: event.tag } : {}),
				...(event.chatRef ? { chat_ref: event.chatRef } : {}),
			}) ?? false,
	)
	disposables.push({ dispose: () => setPlatformNotify(undefined) })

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

	/** The session as the platform is told about it; the machine and workspace are the round's, not the tab's. */
	function registration(
		tab: OpenTaskTab,
		round: { machineId: string; machineLabel: string; workspace: string },
	): CodeSessionRegistration {
		return {
			chat_ref: tab.id,
			machine_id: round.machineId,
			machine_label: round.machineLabel,
			workspace: round.workspace,
			title: tab.title.slice(0, 500),
			status: "open",
			executor: "local",
		}
	}

	/**
	 * Registers every open conversation the platform does not have in this shape yet.
	 *
	 * Driven by the state stream, which fires every 150 ms while a turn runs, so the
	 * round is shaped to cost nothing when there is nothing to say: the tabs' own shape
	 * (`id` + `title`) is compared before any RPC, and the workspace path, hostname and
	 * machine id are read once per round instead of once per tab.
	 */
	async function sync(): Promise<void> {
		if (!client || status !== "online" || syncing) {
			return
		}
		const tabs = controller.listOpenTasks?.() ?? []
		const shape = tabs.map((tab) => `${tab.id}\u0000${tab.title}`).join("\u0001")
		if (shape === syncedShape) {
			mirror.resume()
			return
		}
		syncing = true
		try {
			const round = {
				machineId: store.machineId(),
				machineLabel: os.hostname(),
				workspace: await workspacePath(),
			}
			let registered = true
			for (const tab of tabs) {
				const body = registration(tab, round)
				const key = JSON.stringify(body)
				if (synced.get(tab.id) === key) {
					continue
				}
				try {
					const saved = await client.register(body)
					synced.set(tab.id, key)
					Logger.info(`[Platform] session ${saved.chat_ref} registered (${saved.id})`)
					if (saved.mirror_seq > 0) {
						// the platform already holds part of this transcript (a restarted
						// editor): continue the numbering from what it has
						mirror.seed(saved.chat_ref, saved.mirror_seq, controller.conversationState?.(tab.id)?.messages ?? [])
					}
				} catch (error) {
					Logger.error(`[Platform] could not register session ${tab.id}: ${message(error)}`)
					registered = false
					if (error instanceof PlatformRefused && error.status >= 400 && error.status < 500) {
						// a refused registration (dead token, scope, client) will not
						// succeed for the next conversation either: stop this round
						syncedShape = ""
						return
					}
				}
			}
			// An incomplete round is tried again on the next tick; a complete one is not.
			syncedShape = registered ? shape : ""
			// a batch refused before its session was registered is sent again now
			mirror.resume()
		} finally {
			syncing = false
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
			tunnel.onFrame = undefined
			tunnel.stop()
			tunnel = undefined
		}
		client = undefined
		status = "offline"
		synced.clear()
		syncedShape = ""
		mirror.reset()
		relay.reset()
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
				relay: relayEnabled(),
			},
			nodeSocket,
		)
		tunnel.onStatus = (next) => {
			status = next
			Logger.info(`[Platform] tunnel ${next}`)
			if (next === "online") {
				scheduleSync()
				mirror.resume()
			} else {
				// The relay rides this tunnel: without it every relayed client is gone.
				relay.reset()
			}
		}
		tunnel.onFrame = (frame) => {
			mirror.handleAnswer(frame)
			relay.handleFrame(frame)
		}
		tunnel.onRefused = (code, reason) => {
			lastError = `refused by the platform (${code}${reason ? `: ${reason}` : ""})`
			Logger.warn(`[Platform] tunnel ${lastError}`)
			if (code === 4401) {
				// the platform does not know this token any more: drop it so that
				// the next Connect signs in again instead of dialing with it
				void store.clearToken()
				notify('The platform refused the stored token. Run "Clemlab Code: Platform: Connect" to sign in again.')
			} else {
				notify(
					`The platform refused this machine (${code}${reason ? `: ${reason}` : ""}). Run "Clemlab Code: Platform: Connect" to sign in again.`,
				)
			}
		}
		tunnel.start()
		return true
	}

	/**
	 * The ADR-0035 sign-in: the browser opens the platform's own page, the code
	 * comes back to a loopback listener, and the exchange yields the personal
	 * access token this feature stores. The gateway key in the same answer is for
	 * the model calls, which are not this feature's: it is not kept here.
	 */
	async function signInAndStore(baseUrl: string): Promise<boolean> {
		try {
			const signed = await signIn(baseUrl, {
				openUrl: (url) => openExternal(url),
				clientVersion: ExtensionRegistryInfo.version,
			})
			await store.setToken(signed.token)
			Logger.info(
				`[Platform] signed in${signed.principal?.name ? ` as ${signed.principal.name}` : ""}; scopes: ${signed.scopes.join(", ") || "(none)"}`,
			)
			if (!signed.scopes.includes(CODE_SCOPE)) {
				notify(`The platform did not grant the ${CODE_SCOPE} scope to this sign-in: the tunnel will be refused.`)
			}
			return true
		} catch (error) {
			lastError = `sign-in ${message(error)}`
			const cancelled = error instanceof SignInRefused && error.reason === "access_denied"
			notify(`Clemlab Code sign-in did not complete: ${cancelled ? "it was cancelled in the browser" : message(error)}`)
			return false
		}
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
			const baseUrl = readBaseUrl()
			if (!(await store.token())) {
				notify(`Opening the browser to sign in to ${baseUrl}.`)
				if (!(await signInAndStore(baseUrl))) {
					return
				}
			}
			const started = await connect()
			notify(
				started
					? `Clemlab Code is connecting to ${baseUrl}.`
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
				`Platform relay: ${relayEnabled() ? `on (${relay.size} client(s) connected)` : "off (clemlab-code.platform.relay)"}`,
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

	// The relay opt-in is part of the tunnel hello: flipping it takes effect on
	// the next connection, and turning it off ends the clients it was serving.
	disposables.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (!event.affectsConfiguration(`${CONFIG_SECTION}.relay`)) {
				return
			}
			relay.reset()
			if (tunnel) {
				void connect()
			}
		}),
	)

	// A window that switches folders registers its conversations again with the new
	// workspace: the shape the last round compared does not carry the path.
	disposables.push(
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			syncedShape = ""
			scheduleSync()
		}),
	)

	// The transcript mirror (P1b) follows the same session events the remote
	// notifier does: every open conversation, focused or background, reports
	// its own messages as they settle. A conversation that is no longer open
	// keeps nothing: its position is seeded again from the session on the next
	// registration.
	disposables.push({
		dispose:
			controller.onSessionEvent?.((messages, event) => {
				const chatRef = event.payload.sessionId
				if (!chatRef) {
					return
				}
				const open = (controller.listOpenTasks?.() ?? []).some((tab) => tab.id === chatRef)
				if (!open) {
					mirror.forget(chatRef)
					return
				}
				// observed whether or not the tunnel is online: an offline batch
				// stays pending and is sent when the tunnel comes back
				mirror.observe(chatRef, messages)
			}) ?? (() => {}),
	})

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
