import { readFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import https from "node:https"
import os from "node:os"
import path from "node:path"
import type { Duplex } from "node:stream"
import { type WebSocket, WebSocketServer } from "ws"
import type { Controller } from "@/core/controller/index"
import type { ExtensionMessage, GrpcResponse } from "@/shared/ExtensionMessage"
import { convertClineMessageToProto } from "@/shared/proto-conversions/cline-message"
import { Logger } from "@/shared/services/Logger"
import type { GrpcCancel, GrpcRequest } from "@/shared/WebviewMessage"
import { isRpcAllowed } from "./allowlist"
import { excerpt, type RemoteAuditLog } from "./audit"
import type { DeviceStore, PairingManager } from "./auth"
import { type CertWatcher, watchCertificateFiles } from "./cert-watcher"
import {
	type PairResponse,
	parseClientMessage,
	parsePairRequest,
	parsePushSubscribeRequest,
	parsePushUnsubscribeRequest,
	REMOTE_MAX_FRAME_BYTES,
	REMOTE_MAX_PAIR_BODY_BYTES,
	REMOTE_MAX_UPLOAD_BYTES,
	REMOTE_PROTOCOL_VERSION,
	type RemoteServerMessage,
	type UploadResponse,
} from "./protocol"
import type { PushService } from "./push"
import { remoteConversationScope } from "./scope"
import { type RemoteSocket, WebSocketTransport } from "./socket"
import { sanitizeStateFrame } from "./state-frame"
import { gzipStaticFile, readStaticUiFile, wantsGzip } from "./static-ui"
import { storeUpload } from "./uploads"
import { remoteViewId } from "./view"

const HELLO_TIMEOUT_MS = 10_000
const HEARTBEAT_INTERVAL_MS = 30_000
/** App-specific WebSocket close code used for auth failures. */
const CLOSE_UNAUTHORIZED = 4401
/**
 * Bytes a socket may have buffered before it is treated as a stalled consumer
 * and dropped. `ws.send()` queues in memory without bound, so this is the only
 * thing keeping a slow remote client from pinning state snapshots in the
 * extension host heap.
 */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024
/**
 * How long `start()` keeps retrying while the port is still bound. After a window
 * reload the previous extension host can take a moment to exit; retrying avoids
 * forcing the user to re-run "Arm Remote Control" by hand. 35 s covers the worst
 * case of a host running an older build, whose `stop()` could wait out the 30 s
 * WebSocket close timeout before closing the listener.
 */
const DEFAULT_PORT_RETRY_MS = 35_000
const DEFAULT_PORT_RETRY_INTERVAL_MS = 500
const MAX_PORT_RETRY_INTERVAL_MS = 2_000
/** Upper bound for `stop()` waiting on socket shutdown (the listener is already closed). */
const STOP_GRACE_MS = 1_000
/**
 * How long a `presence: visible` report suppresses push notifications. The client
 * refreshes it on its heartbeat, so a suspended tab that stops reporting becomes
 * "not visible" after this window and notifications resume.
 */
const VISIBLE_WINDOW_MS = 90_000

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) {
		return undefined
	}
	const code = (error as { code?: unknown }).code
	return typeof code === "string" ? code : undefined
}

/** Resolves `promise`, or after `ms`, whichever comes first (never rejects). */
function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
		void promise.then(
			() => {
				clearTimeout(timer)
				resolve()
			},
			() => {
				clearTimeout(timer)
				resolve()
			},
		)
	})
}

export interface RemoteBridgeConfig {
	host: string
	port: number
	certPath: string
	keyPath: string
	/** Directory with the built remote UI (`remote-ui/dist`); optional. */
	uiDir?: string
}

/** Mirrors the webview postMessage callback used by the ProtoBus handler. */
export type PostMessageToWebview = (message: ExtensionMessage) => Thenable<boolean | undefined>

/**
 * The ProtoBus entry points the bridge forwards to. Injected so `server.ts`
 * stays free of the controller module graph (and can be unit-tested without
 * the VS Code extension host).
 */
export interface RemoteGrpcDispatcher {
	handleGrpcRequest: (controller: Controller, postMessage: PostMessageToWebview, request: GrpcRequest) => Promise<void>
	handleGrpcRequestCancel: (postMessage: PostMessageToWebview, request: GrpcCancel) => Promise<void>
	cancelRequest: (requestId: string) => boolean
}

export interface RemoteBridgeDeps {
	getController: () => Controller
	dispatch: RemoteGrpcDispatcher
	devices: DeviceStore
	pairing: PairingManager
	audit: RemoteAuditLog
	serverVersion: string
	onStatusChanged?: () => void
	/** Where files uploaded from a paired device are stored (defaults to a temp dir). */
	uploadsDir?: string
	/** Web Push service; when present its VAPID public key is sent in `welcome`. */
	push?: PushService
	/** Certificate hot-reload tuning; tests use a short interval instead of the 15 s default. */
	certWatchOptions?: { intervalMs?: number; debounceMs?: number }
}

export interface RemoteBridgeStatus {
	running: boolean
	host?: string
	port?: number
	connectedDevices: number
}

export interface RemoteBridgeStartOptions {
	/**
	 * Total time to keep retrying while the port is still bound by another process
	 * (e.g. the previous extension host after a window reload). Default 35 s.
	 */
	portRetryMs?: number
	/** Initial delay between retries (default 500 ms); backs off up to 2 s. */
	portRetryIntervalMs?: number
	/** Called every time a retry is scheduled, so the caller can surface progress. */
	onWaitingForPort?: (info: { port: number; attempt: number; elapsedMs: number }) => void
}

interface SocketState {
	authenticated: boolean
	deviceId?: string
	deviceName?: string
	remoteAddress?: string
	/** Where the connection came from: the bridge's own listener, or a platform relay (P2a). */
	via: "local" | "platform"
	/** The platform's client id, for a relayed connection. */
	clientId?: string
	requestIds: Set<string>
	/** Partial-message streams this socket opened, by request id (see subscribeSharedPartials). */
	partialSubscriptions: Map<string, () => void>
	alive: boolean
	/** Last `presence` report from the app (whether it is on screen). */
	visible?: boolean
	lastVisibleAt?: number
}

/** Reads a JSON body with a hard size cap. */
function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let size = 0
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => {
			size += chunk.length
			if (size > maxBytes) {
				reject(new Error("Request body too large"))
				req.destroy()
				return
			}
			chunks.push(chunk)
		})
		req.on("end", () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"))
			} catch {
				reject(new Error("Invalid JSON body"))
			}
		})
		req.on("error", reject)
	})
}

/** Reads a raw body with a hard size cap (uploads are binary, not JSON). */
function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		let size = 0
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => {
			size += chunk.length
			if (size > maxBytes) {
				reject(new Error(`File is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB`))
				req.destroy()
				return
			}
			chunks.push(chunk)
		})
		req.on("end", () => resolve(Buffer.concat(chunks)))
		req.on("error", reject)
	})
}

/** Extracts the device token from an `Authorization: Bearer …` header. */
function bearerToken(header: string | string[] | undefined): string | undefined {
	const value = Array.isArray(header) ? header[0] : header
	if (!value) {
		return undefined
	}
	const match = /^Bearer\s+(.+)$/i.exec(value.trim())
	return match?.[1]?.trim() || undefined
}

/** Host part of a push endpoint, for the audit log (the full URL carries a capability token). */
function endpointHost(endpoint: string): string {
	try {
		return new URL(endpoint).host
	} catch {
		return "invalid"
	}
}

/**
 * The device id a platform client is known by (P2a, ADR-0037). Stable per
 * client, so its view (`remote:platform:<client_id>`) and the conversation it
 * was looking at survive a reconnect; `platform:` keeps it apart from the ids
 * `DeviceStore` hands to paired devices.
 */
export function platformDeviceId(clientId: string): string {
	return `platform:${clientId}`
}

/** Short, loggable excerpt of the prompt/approval carried by a request, if any. */
function promptExcerpt(request: GrpcRequest): string | undefined {
	const message = request.message as { text?: string; response_type?: string } | undefined
	if (request.method === "newTask") {
		return excerpt(message?.text)
	}
	if (request.method === "askResponse") {
		return excerpt(message?.text || message?.response_type)
	}
	return undefined
}

/**
 * HTTPS/WSS server that exposes the same ProtoBus RPC surface as the sidebar to
 * paired remote devices. It does not re-implement any logic: allowed requests
 * are forwarded to `handleGrpcRequest`, so the remote client sees exactly the
 * same Controller, task, messages and approval prompts as the local webview.
 *
 * From P2a (ADR-0037) the same bridge also serves platform clients: a client
 * that reaches the platform is relayed down this machine's outbound tunnel
 * (`openRelaySession`) and gets exactly what a paired device on this listener
 * gets — the same allowlist, the same per-conversation switches, its own view.
 * The relay needs no listener: a machine that never armed remote control can
 * still be driven from the platform when the user allows it.
 */
export class RemoteBridge {
	private server?: https.Server
	private wss?: WebSocketServer
	private sockets = new Map<RemoteSocket, SocketState>()
	private heartbeat?: NodeJS.Timeout
	private config?: RemoteBridgeConfig
	private certWatcher?: CertWatcher
	private starting?: Promise<void>

	constructor(private readonly deps: RemoteBridgeDeps) {}

	getStatus(): RemoteBridgeStatus {
		return {
			running: Boolean(this.server),
			host: this.config?.host,
			port: this.config?.port,
			connectedDevices: [...this.sockets.values()].filter((state) => state.authenticated).length,
		}
	}

	/**
	 * True while a paired device reports it is on screen. The notifier checks this
	 * before pushing so a notification never fires for something the user is
	 * already looking at.
	 */
	isClientVisible(now = Date.now()): boolean {
		for (const state of this.sockets.values()) {
			if (state.authenticated && state.visible && now - (state.lastVisibleAt ?? 0) < VISIBLE_WINDOW_MS) {
				return true
			}
		}
		return false
	}

	async start(config: RemoteBridgeConfig, options: RemoteBridgeStartOptions = {}): Promise<void> {
		while (this.starting) {
			// Another arm is in flight (auto re-arm racing the command): wait for it, then
			// re-check below whether it already satisfied this request.
			await this.starting.catch(() => {})
		}
		const attempt = this.startInternal(config, options)
		this.starting = attempt
		try {
			await attempt
		} finally {
			if (this.starting === attempt) {
				this.starting = undefined
			}
		}
	}

	private async startInternal(config: RemoteBridgeConfig, options: RemoteBridgeStartOptions): Promise<void> {
		if (this.server) {
			const current = this.config
			const sameConfig =
				current !== undefined &&
				current.host === config.host &&
				current.port === config.port &&
				current.certPath === config.certPath &&
				current.keyPath === config.keyPath &&
				current.uiDir === config.uiDir
			if (sameConfig) {
				// Idempotent: auto-arm can race a manual arm, and the command may be run twice.
				return
			}
			// Different settings (e.g. a new port): restart with the new config.
			await this.stop()
		}
		if (!config.certPath || !config.keyPath) {
			throw new Error(
				"TLS is required for the remote bridge. Set 'clemlab-code.remote.certPath' and 'clemlab-code.remote.keyPath' to a PEM certificate/key pair, then arm remote control again.",
			)
		}

		const [cert, key] = await Promise.all([readFile(config.certPath), readFile(config.keyPath)])

		const server = https.createServer({ cert, key }, (req, res) => {
			void this.handleHttpRequest(req, res)
		})
		const wss = new WebSocketServer({ noServer: true, maxPayload: REMOTE_MAX_FRAME_BYTES })

		server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
			const pathname = new URL(req.url ?? "/", "https://localhost").pathname
			if (pathname !== "/rpc") {
				socket.destroy()
				return
			}
			wss.handleUpgrade(req, socket, head, (ws) => {
				this.handleConnection(ws, req)
			})
		})

		await this.listenWithRetry(server, wss, config, options)

		this.server = server
		this.wss = wss
		this.config = config
		this.heartbeat = setInterval(() => this.runHeartbeat(), HEARTBEAT_INTERVAL_MS)
		this.heartbeat.unref?.()
		this.certWatcher = watchCertificateFiles(
			[config.certPath, config.keyPath],
			() => {
				void this.reloadCertificate(server, config)
			},
			this.deps.certWatchOptions,
		)
		Logger.info(`[Remote] Bridge armed on https://${config.host}:${config.port}`)
		this.deps.onStatusChanged?.()
	}

	/**
	 * Binds the listener, retrying while the port is still held. The usual cause is
	 * the previous extension host exiting after a window reload: VS Code starts the
	 * new host before the old one has released the socket, so failing on the first
	 * EADDRINUSE would force a manual retry.
	 */
	private async listenWithRetry(
		server: https.Server,
		wss: WebSocketServer,
		config: RemoteBridgeConfig,
		options: RemoteBridgeStartOptions,
	): Promise<void> {
		const retryMs = Math.max(0, options.portRetryMs ?? DEFAULT_PORT_RETRY_MS)
		const baseInterval = Math.max(10, options.portRetryIntervalMs ?? DEFAULT_PORT_RETRY_INTERVAL_MS)
		const startedAt = Date.now()
		const deadline = startedAt + retryMs
		let attempt = 0

		for (;;) {
			try {
				await new Promise<void>((resolve, reject) => {
					const onError = (error: Error) => {
						server.off("listening", onListening)
						reject(error)
					}
					const onListening = () => {
						server.off("error", onError)
						resolve()
					}
					server.once("error", onError)
					server.once("listening", onListening)
					server.listen(config.port, config.host)
				})
				return
			} catch (error) {
				const code = errorCode(error)
				if (code !== "EADDRINUSE" || Date.now() >= deadline) {
					// Release the half-built server so a later attempt starts clean.
					try {
						wss.close()
					} catch {
						// already closed
					}
					if (code === "EADDRINUSE") {
						const waited = Math.round((Date.now() - startedAt) / 1000)
						throw new Error(
							`Port ${config.port} is still in use after ${waited}s. Another VS Code window may have remote control armed, or another process is using the port. Disarm the other window or set 'clemlab-code.remote.port' to a free port.`,
							{ cause: error },
						)
					}
					throw error
				}
				attempt += 1
				options.onWaitingForPort?.({ port: config.port, attempt, elapsedMs: Date.now() - startedAt })
				const delayMs = Math.min(baseInterval * attempt, MAX_PORT_RETRY_INTERVAL_MS)
				await new Promise<void>((resolve) => {
					setTimeout(resolve, delayMs)
				})
			}
		}
	}

	async stop(): Promise<void> {
		if (this.heartbeat) {
			clearInterval(this.heartbeat)
			this.heartbeat = undefined
		}
		if (this.certWatcher) {
			this.certWatcher.close()
			this.certWatcher = undefined
		}

		const server = this.server
		this.server = undefined
		this.config = undefined
		const wss = this.wss
		this.wss = undefined
		const sockets = [...this.sockets.keys()]
		this.sockets.clear()

		// Close the listening socket FIRST. `wss.close()` waits for the peer's close
		// handshake, and `ws` only gives up after 30 s — which is how long a window
		// reload used to keep the port bound while a suspended phone never answered.
		// `server.close()` releases the port synchronously; the callback only waits
		// for in-flight connections.
		const closed = server ? new Promise<void>((resolve) => server.close(() => resolve())) : undefined
		// Node >= 18.2: destroy keep-alive connections so `close()` can finish now.
		server?.closeAllConnections?.()

		for (const ws of sockets) {
			// `terminate()` destroys the TCP socket immediately; `close()` would wait
			// up to 30 s for a close frame that a backgrounded phone may never send.
			// Upgraded sockets are detached from the HTTP server, so `close()` would
			// otherwise wait on them even after `closeAllConnections()`.
			try {
				ws.terminate()
			} catch {
				// socket already gone
			}
		}
		if (closed) {
			await withTimeout(closed, STOP_GRACE_MS)
		}

		if (wss) {
			await withTimeout(new Promise<void>((resolve) => wss.close(() => resolve())), STOP_GRACE_MS)
		}

		Logger.info("[Remote] Bridge disarmed")
		this.deps.onStatusChanged?.()
	}

	/**
	 * Re-reads the PEM pair from disk and swaps it into the running server so
	 * renewed certificates take effect without dropping the listener.
	 */
	private async reloadCertificate(server: https.Server, config: RemoteBridgeConfig): Promise<void> {
		// `setSecureContext` is a Node (Electron) API; some alternate runtimes (e.g. Bun) lack it.
		if (typeof server.setSecureContext !== "function") {
			Logger.warn(
				"[Remote] This runtime cannot hot-reload TLS certificates; re-arm the bridge to pick up the renewed certificate.",
			)
			return
		}
		try {
			const [cert, key] = await Promise.all([readFile(config.certPath), readFile(config.keyPath)])
			server.setSecureContext({ cert, key })
			Logger.info(`[Remote] Reloaded TLS certificate from ${config.certPath}`)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			Logger.error(`[Remote] Failed to reload TLS certificate (keeping the previous one): ${message}`)
		}
	}

	private uploadsDir(): string {
		return this.deps.uploadsDir ?? path.join(os.tmpdir(), "clemlab-remote-uploads")
	}

	private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const pathname = new URL(req.url ?? "/", "https://localhost").pathname
		const sendJson = (status: number, body: unknown) => {
			const payload = JSON.stringify(body)
			res.writeHead(status, {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
				"Content-Length": Buffer.byteLength(payload),
			})
			res.end(payload)
		}

		if (pathname === "/health" && req.method === "GET") {
			sendJson(200, {
				ok: true,
				name: "clemlab-code-remote",
				protocolVersion: REMOTE_PROTOCOL_VERSION,
				serverVersion: this.deps.serverVersion,
			})
			return
		}

		if (pathname === "/pair" && req.method === "POST") {
			let body: unknown
			try {
				body = await readJsonBody(req, REMOTE_MAX_PAIR_BODY_BYTES)
			} catch (error) {
				sendJson(400, { error: "bad_request", message: error instanceof Error ? error.message : "Invalid body" })
				return
			}
			const pairRequest = parsePairRequest(body)
			if (!pairRequest) {
				sendJson(400, { error: "bad_request", message: "Expected { code, deviceName }" })
				return
			}
			if (!this.deps.pairing.isActive()) {
				sendJson(403, {
					error: "pairing_not_active",
					message: "No pairing code is active. Run 'Clemlab Code: Remote: Pair a Device' first.",
				})
				return
			}
			const result = await this.deps.pairing.redeem(pairRequest.code, pairRequest.deviceName)
			if (!result) {
				await this.deps.audit.write("pair_failed", { remoteAddress: req.socket.remoteAddress })
				sendJson(403, { error: "invalid_code", message: "Invalid or expired pairing code" })
				return
			}
			await this.deps.audit.write("pair", {
				deviceId: result.device.id,
				deviceName: result.device.name,
				remoteAddress: req.socket.remoteAddress,
			})
			const response: PairResponse = {
				token: result.token,
				deviceId: result.device.id,
				deviceName: result.device.name,
			}
			sendJson(200, response)
			return
		}

		// File uploads from a paired device. The file lands on the host's disk
		// (where the extension and the SDK run) and the response carries the
		// absolute path to hand to the SDK as `files`; images also come back as a
		// data URL so the UI can preview them and send them as `images`.
		if (pathname === "/upload" && req.method === "POST") {
			const token = bearerToken(req.headers.authorization)
			const device = token ? await this.deps.devices.verify(token) : undefined
			if (!device) {
				await this.deps.audit.write("upload_denied", { remoteAddress: req.socket.remoteAddress })
				sendJson(401, { error: "unauthorized", message: "Pair this device before uploading files" })
				return
			}
			let body: Buffer
			try {
				body = await readRawBody(req, REMOTE_MAX_UPLOAD_BYTES)
			} catch (error) {
				sendJson(413, { error: "too_large", message: error instanceof Error ? error.message : "Upload failed" })
				return
			}
			if (body.length === 0) {
				sendJson(400, { error: "bad_request", message: "Empty upload" })
				return
			}
			const headerName = req.headers["x-file-name"]
			let requestedName: string | undefined
			if (typeof headerName === "string") {
				try {
					requestedName = decodeURIComponent(headerName)
				} catch {
					// Malformed percent-encoding: fall back to the raw header; sanitizeUploadName cleans it.
					requestedName = headerName
				}
			} else {
				requestedName = new URL(req.url ?? "/", "https://localhost").searchParams.get("name") || undefined
			}
			try {
				const stored: UploadResponse = await storeUpload({
					dir: this.uploadsDir(),
					name: requestedName,
					body,
					mime: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
				})
				await this.deps.audit.write("upload", {
					deviceId: device.id,
					name: stored.name,
					size: stored.size,
				})
				sendJson(200, stored)
			} catch (error) {
				Logger.error(`[Remote] Upload failed: ${error instanceof Error ? error.message : String(error)}`)
				sendJson(500, { error: "internal_error", message: "Could not store the uploaded file" })
			}
			return
		}

		// Web Push subscription registration from a paired device. The browser's
		// PushSubscription (endpoint + keys) is stored on the device record; the host
		// encrypts notification payloads to those keys when a task finishes or needs
		// input (see push.ts / notifier.ts).
		if ((pathname === "/push/subscribe" || pathname === "/push/unsubscribe") && req.method === "POST") {
			const token = bearerToken(req.headers.authorization)
			const device = token ? await this.deps.devices.verify(token) : undefined
			if (!device) {
				sendJson(401, { error: "unauthorized", message: "Pair this device before subscribing to notifications" })
				return
			}
			let body: unknown
			try {
				body = await readJsonBody(req, REMOTE_MAX_PAIR_BODY_BYTES)
			} catch (error) {
				sendJson(400, { error: "bad_request", message: error instanceof Error ? error.message : "Invalid body" })
				return
			}
			if (pathname === "/push/subscribe") {
				const request = parsePushSubscribeRequest(body)
				if (!request) {
					sendJson(400, { error: "bad_request", message: "Expected { endpoint, keys: { p256dh, auth } }" })
					return
				}
				await this.deps.devices.addPushSubscription(device.id, request)
				await this.deps.audit.write("push_subscribe", {
					deviceId: device.id,
					endpointHost: endpointHost(request.endpoint),
				})
				sendJson(200, { ok: true })
				return
			}
			const request = parsePushUnsubscribeRequest(body)
			if (!request) {
				sendJson(400, { error: "bad_request", message: "Expected { endpoint }" })
				return
			}
			await this.deps.devices.removePushSubscription(device.id, request.endpoint)
			await this.deps.audit.write("push_unsubscribe", { deviceId: device.id })
			sendJson(200, { ok: true })
			return
		}

		// Static remote UI (built bundle). Same origin as /pair and /rpc, so the
		// browser client needs no CORS handling and can derive its URLs.
		if (req.method === "GET" && this.config?.uiDir) {
			const file = await readStaticUiFile(this.config.uiDir, pathname)
			if (file) {
				const headers: Record<string, string | number> = {
					"Content-Type": file.contentType,
					ETag: file.etag,
					// The body depends on Accept-Encoding, so a cache must key on it too.
					Vary: "Accept-Encoding",
					// Vite puts a content hash in every /assets/ name, so a build never
					// reuses one: the browser may keep those for good instead of asking
					// again on each load. index.html and the service worker stay no-store.
					"Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store",
				}
				if (req.headers["if-none-match"] === file.etag) {
					res.writeHead(304, headers)
					res.end()
					return
				}
				// The bundle is ~400 KB of JS and ~123 KB gzipped; the compressed body is
				// cached per file version, so deflating is paid once, not per page load.
				const acceptEncoding = req.headers["accept-encoding"]
				const gzipped = wantsGzip(Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding, file)
				const body = gzipped ? await gzipStaticFile(file) : file.body
				if (gzipped) {
					headers["Content-Encoding"] = "gzip"
				}
				headers["Content-Length"] = body.length
				res.writeHead(200, headers)
				res.end(body)
				return
			}
			if (pathname === "/" || pathname === "/chat" || pathname === "/chat/") {
				sendJson(404, {
					error: "ui_not_built",
					message: "The remote UI bundle is missing. Build apps/vscode/remote-ui and reinstall the extension.",
				})
				return
			}
		}

		sendJson(404, { error: "not_found" })
	}

	private handleConnection(ws: WebSocket, req: IncomingMessage): void {
		this.attachSocket(new WebSocketTransport(ws), { remoteAddress: req.socket.remoteAddress })
		ws.on("error", (error: Error) => {
			Logger.warn(`[Remote] Socket error: ${error.message}`)
		})
	}

	/**
	 * Serves a platform client relayed down the machine's tunnel (P2a, ADR-0037).
	 *
	 * The platform has already authenticated the human (its own sign-in, the
	 * `code:use` scope, the machine belongs to that owner) and asserts the
	 * client's identity; from here the connection is a device like any other: it
	 * is answered `welcome`, its RPCs pass the allowlist and the per-conversation
	 * switches, and it gets its own view (`remote:platform:<client_id>`). The
	 * machine's opt-in (`clemlab-code.platform.relay`) is checked before this is
	 * called: the bridge itself refuses nothing here that it would not refuse a
	 * paired device.
	 */
	openRelaySession(socket: RemoteSocket, client: { clientId: string; clientName: string }): void {
		const state = this.attachSocket(socket, { via: "platform", clientId: client.clientId })
		state.authenticated = true
		state.deviceId = platformDeviceId(client.clientId)
		state.deviceName = client.clientName
		void this.deps.audit.write("connect", {
			deviceId: state.deviceId,
			deviceName: state.deviceName,
			via: "platform",
			clientId: client.clientId,
		})
		void this.send(socket, {
			type: "welcome",
			protocolVersion: REMOTE_PROTOCOL_VERSION,
			deviceId: state.deviceId,
			deviceName: state.deviceName,
			serverVersion: this.deps.serverVersion,
			// Push is the platform's from P2b; a relayed client never subscribes here.
			pushPublicKey: undefined,
		})
		this.deps.onStatusChanged?.()
	}

	/** Wires one connection to the bridge: hello deadline, heartbeat, cleanup. */
	private attachSocket(
		socket: RemoteSocket,
		meta: { remoteAddress?: string; via?: "local" | "platform"; clientId?: string },
	): SocketState {
		const state: SocketState = {
			authenticated: false,
			remoteAddress: meta.remoteAddress,
			via: meta.via ?? "local",
			clientId: meta.clientId,
			requestIds: new Set(),
			partialSubscriptions: new Map(),
			alive: true,
		}
		this.sockets.set(socket, state)

		const helloTimer = setTimeout(() => {
			if (!state.authenticated) {
				void this.send(socket, { type: "error", code: "unauthorized", message: "No hello received" })
				socket.close(CLOSE_UNAUTHORIZED, "hello timeout")
			}
		}, HELLO_TIMEOUT_MS)
		helloTimer.unref?.()

		socket.onPong(() => {
			state.alive = true
		})
		socket.onMessage((raw) => {
			void this.handleMessage(socket, state, raw)
		})
		socket.onClose(() => {
			clearTimeout(helloTimer)
			this.sockets.delete(socket)
			for (const requestId of state.requestIds) {
				this.deps.dispatch.cancelRequest(requestId)
			}
			state.requestIds.clear()
			for (const unsubscribe of state.partialSubscriptions.values()) {
				unsubscribe()
			}
			state.partialSubscriptions.clear()
			if (state.authenticated) {
				void this.deps.audit.write("disconnect", {
					deviceId: state.deviceId,
					deviceName: state.deviceName,
					remoteAddress: state.remoteAddress,
					...(state.via === "platform" ? { via: "platform", clientId: state.clientId } : {}),
				})
			}
			this.deps.onStatusChanged?.()
		})
		return state
	}

	/** VAPID public key for the `welcome` frame; undefined when push is not configured. */
	private async pushPublicKey(): Promise<string | undefined> {
		if (!this.deps.push) {
			return undefined
		}
		try {
			return await this.deps.push.publicKey()
		} catch (error) {
			Logger.warn(`[Remote] Push public key unavailable: ${error instanceof Error ? error.message : String(error)}`)
			return undefined
		}
	}

	private async handleMessage(socket: RemoteSocket, state: SocketState, raw: string): Promise<void> {
		const message = parseClientMessage(raw)
		if (!message) {
			void this.send(socket, { type: "error", code: "bad_request", message: "Invalid message" })
			return
		}

		if (!state.authenticated) {
			if (message.type !== "hello") {
				void this.send(socket, { type: "error", code: "unauthorized", message: "Authenticate with hello first" })
				socket.close(CLOSE_UNAUTHORIZED, "unauthenticated")
				return
			}
			const device = await this.deps.devices.verify(message.token)
			if (!device) {
				await this.deps.audit.write("auth_failed", { remoteAddress: state.remoteAddress })
				void this.send(socket, { type: "error", code: "unauthorized", message: "Unknown device token" })
				socket.close(CLOSE_UNAUTHORIZED, "invalid token")
				return
			}
			state.authenticated = true
			state.deviceId = device.id
			state.deviceName = device.name
			void this.deps.devices.touch(device.id)
			await this.deps.audit.write("connect", {
				deviceId: device.id,
				deviceName: device.name,
				remoteAddress: state.remoteAddress,
			})
			void this.send(socket, {
				type: "welcome",
				protocolVersion: REMOTE_PROTOCOL_VERSION,
				deviceId: device.id,
				deviceName: device.name,
				serverVersion: this.deps.serverVersion,
				pushPublicKey: await this.pushPublicKey(),
			})
			this.deps.onStatusChanged?.()
			return
		}

		switch (message.type) {
			case "ping":
				// The client pings every 20 s; a visible app refreshes its presence
				// window so a suspended tab stops suppressing notifications on its own.
				if (state.visible) {
					state.lastVisibleAt = Date.now()
				}
				void this.send(socket, { type: "pong" })
				return
			case "presence":
				state.visible = message.visible
				state.lastVisibleAt = message.visible ? Date.now() : undefined
				return
			case "hello":
				void this.send(socket, { type: "error", code: "bad_request", message: "Already authenticated" })
				return
			case "grpc_request_cancel": {
				const cancel = message.grpc_request_cancel
				state.requestIds.delete(cancel.request_id)
				const unsubscribe = state.partialSubscriptions.get(cancel.request_id)
				if (unsubscribe) {
					unsubscribe()
					state.partialSubscriptions.delete(cancel.request_id)
				}
				await this.deps.audit.write("cancel", { deviceId: state.deviceId, requestId: cancel.request_id })
				await this.deps.dispatch.handleGrpcRequestCancel(this.postMessageFor(socket), cancel)
				return
			}
			case "grpc_request":
				await this.dispatchGrpcRequest(socket, state, message.grpc_request)
				return
		}
	}

	private async dispatchGrpcRequest(socket: RemoteSocket, state: SocketState, request: GrpcRequest): Promise<void> {
		if (!isRpcAllowed(request.service, request.method)) {
			await this.deps.audit.write("rpc_denied", {
				deviceId: state.deviceId,
				service: request.service,
				method: request.method,
				requestId: request.request_id,
			})
			void this.send(socket, {
				type: "grpc_response",
				grpc_response: {
					error: `RPC not allowed from remote: ${request.service}.${request.method}`,
					request_id: request.request_id,
					is_streaming: false,
				},
			})
			return
		}

		// The remote-control switch is per conversation: a paired device may only
		// drive a conversation that is shared with remote devices (see scope.ts).
		const controller = this.deps.getController()
		// Each device is its own view (see src/remote/view.ts): it looks at one
		// shared conversation of its own choosing, and its state, transcript and
		// controls all resolve against that conversation instead of the host's
		// focused tab. The default binding is the host's focused conversation when
		// that one is shared, else the newest shared conversation.
		const viewId = state.deviceId ? remoteViewId(state.deviceId) : undefined
		controller.ensureRemoteView?.(viewId)
		const scope = remoteConversationScope(request.service, request.method, request.message)
		// The scope resolves inside the device's view: a `focused` request acts on
		// the conversation the device is looking at, which is not necessarily the
		// one the host has focused.
		const shared = controller.runInView(viewId, () =>
			scope.kind === "focused"
				? controller.isRemoteControlEnabled?.() === true
				: scope.kind === "task"
					? controller.isRemoteControlEnabled?.(scope.taskId) === true
					: true,
		)
		if (!shared) {
			await this.deps.audit.write("rpc_denied", {
				deviceId: state.deviceId,
				service: request.service,
				method: request.method,
				requestId: request.request_id,
			})
			void this.send(socket, {
				type: "grpc_response",
				grpc_response: {
					error: "Remote control is not enabled for this conversation",
					request_id: request.request_id,
					is_streaming: false,
				},
			})
			return
		}

		state.requestIds.add(request.request_id)
		await this.deps.audit.write("rpc", {
			deviceId: state.deviceId,
			service: request.service,
			method: request.method,
			requestId: request.request_id,
			streaming: request.is_streaming,
			prompt: promptExcerpt(request),
			...(state.via === "platform" ? { via: "platform", clientId: state.clientId } : {}),
		})

		const respondWithError = (error: unknown) => {
			void this.send(socket, {
				type: "grpc_response",
				grpc_response: {
					error: error instanceof Error ? error.message : String(error),
					request_id: request.request_id,
					is_streaming: false,
				},
			})
		}

		// The partial-message stream is a host-wide broadcast, so the bridge serves
		// it itself and forwards only the shared conversations.
		if (request.service === "cline.UiService" && request.method === "subscribeToPartialMessage") {
			this.subscribeSharedPartials(socket, state, request)
			return
		}

		try {
			const post = this.postMessageFor(socket)
			// The device's own view (see src/remote/view.ts): every handler the
			// request reaches — state, transcript, focus, mode, ask answers — acts on
			// the conversation this device is looking at.
			const scoped: GrpcRequest = viewId ? { ...request, view_id: viewId } : request
			// A task a paired device starts is shared with remote devices from the
			// start: the user asked for it from the remote UI.
			const run =
				scope.kind === "create"
					? controller.runRemoteOriginatedTask(() => this.deps.dispatch.handleGrpcRequest(controller, post, scoped))
					: this.deps.dispatch.handleGrpcRequest(controller, post, scoped)
			void run.catch(respondWithError).finally(() => {
				if (!request.is_streaming) {
					state.requestIds.delete(request.request_id)
				}
			})
		} catch (error) {
			state.requestIds.delete(request.request_id)
			respondWithError(error)
		}
	}

	/**
	 * Streams the in-flight messages of the conversation a paired device is
	 * looking at.
	 *
	 * `UiService.subscribeToPartialMessage` is a host-wide broadcast: it forwards
	 * every session's partials to every subscriber (the webview's own subscription
	 * relies on that), so a remote socket cannot use it directly — a paired device
	 * would see the live text of conversations the user did not share. The bridge
	 * listens to the session events itself instead and forwards a conversation
	 * only while its remote-control switch is on AND it is the focused one: the
	 * device merges partials into the single transcript it shows, so a background
	 * tab's in-flight rows would land in another conversation's transcript (the
	 * webview's own bridge listener scopes the same way). A device that connects
	 * while nothing is shared therefore gets an idle stream instead of a denial,
	 * and starts streaming as soon as the host shares and focuses a conversation.
	 */
	private subscribeSharedPartials(socket: RemoteSocket, state: SocketState, request: GrpcRequest): void {
		const controller = this.deps.getController()
		const requestId = request.request_id
		// The conversation this device is looking at is the one its view shows.
		const viewId = state.deviceId ? remoteViewId(state.deviceId) : undefined
		const unsubscribe = controller.onSessionEvent((messages, event) => {
			// The SDK session id is the conversation (task) id.
			const sessionId = event.payload.sessionId
			if (!controller.isRemoteControlEnabled(sessionId)) {
				return
			}
			if (controller.runInView(viewId, () => controller.task?.taskId) !== sessionId) {
				return
			}
			for (const message of messages) {
				void this.send(socket, {
					type: "grpc_response",
					grpc_response: {
						message: convertClineMessageToProto(message),
						request_id: requestId,
						is_streaming: true,
					},
				})
			}
		})
		state.partialSubscriptions.set(requestId, unsubscribe)
	}

	/** Adapts the webview postMessage channel to this socket. */
	private postMessageFor(socket: RemoteSocket): PostMessageToWebview {
		return async (message: ExtensionMessage) => {
			const grpcResponse = message?.grpc_response as GrpcResponse | undefined
			if (!grpcResponse) {
				return false
			}
			// A remote client never receives the transcript inline: it fetches it with
			// StateService.getTaskMessages (see state-frame.ts).
			const safeResponse = sanitizeStateFrame(grpcResponse)
			return this.send(socket, { type: "grpc_response", grpc_response: safeResponse })
		}
	}

	/**
	 * Send one frame to a socket.
	 *
	 * Backpressure: `ws.send()` only queues into the socket's in-memory buffer and
	 * returns immediately, so resolving on the callback is what makes the host's
	 * state-push coalescer (CoalescingStream in subscribeToState) actually wait for
	 * this consumer to drain — without it `inFlight` is always false and a slow
	 * remote client accumulates one queued snapshot per push. A socket whose
	 * buffer already exceeds MAX_BUFFERED_BYTES is dropped as a slow consumer.
	 */
	private send(socket: RemoteSocket, message: RemoteServerMessage): Promise<boolean> {
		if (!socket.isOpen()) {
			return Promise.resolve(false)
		}
		const buffered = socket.bufferedAmount()
		if (buffered > MAX_BUFFERED_BYTES) {
			Logger.warn(`[Remote] Dropping slow consumer with ${buffered} bytes buffered`)
			this.dropSlowConsumer(socket)
			return Promise.resolve(false)
		}
		let data: string
		try {
			data = JSON.stringify(message)
		} catch (error) {
			Logger.warn(`[Remote] Failed to serialize frame: ${error instanceof Error ? error.message : String(error)}`)
			return Promise.resolve(false)
		}
		return new Promise<boolean>((resolve) => {
			try {
				socket.send(data, (error?: Error) => {
					if (error) {
						Logger.warn(`[Remote] Failed to send frame: ${error.message}`)
						resolve(false)
					} else {
						resolve(true)
					}
				})
			} catch (error) {
				Logger.warn(`[Remote] Failed to send frame: ${error instanceof Error ? error.message : String(error)}`)
				resolve(false)
			}
		})
	}

	/** Close a socket that cannot keep up; the close handler cleans up its state. */
	private dropSlowConsumer(socket: RemoteSocket): void {
		try {
			socket.close(1013, "slow consumer")
		} catch {
			// socket already gone
		}
		const timer = setTimeout(() => {
			try {
				socket.terminate()
			} catch {
				// ignore
			}
		}, 1_000)
		timer.unref?.()
	}

	private runHeartbeat(): void {
		for (const [socket, state] of this.sockets) {
			// A relayed client has no websocket of its own to ping: the tunnel's
			// heartbeat already covers that link, and its frames are its liveness.
			if (!socket.ping) {
				continue
			}
			if (!state.alive) {
				socket.terminate()
				continue
			}
			state.alive = false
			try {
				socket.ping()
			} catch {
				// socket is going away; the close handler will clean up
			}
		}
	}
}
