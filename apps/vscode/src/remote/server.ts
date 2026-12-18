import { readFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import https from "node:https"
import type { Duplex } from "node:stream"
import { type RawData, WebSocket, WebSocketServer } from "ws"
import type { Controller } from "@/core/controller/index"
import type { ExtensionMessage, GrpcResponse } from "@/shared/ExtensionMessage"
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
	REMOTE_MAX_FRAME_BYTES,
	REMOTE_MAX_PAIR_BODY_BYTES,
	REMOTE_PROTOCOL_VERSION,
	type RemoteServerMessage,
} from "./protocol"
import { readStaticUiFile } from "./static-ui"

const HELLO_TIMEOUT_MS = 10_000
const HEARTBEAT_INTERVAL_MS = 30_000
/** App-specific WebSocket close code used for auth failures. */
const CLOSE_UNAUTHORIZED = 4401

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
	/** Certificate hot-reload tuning; tests use a short interval instead of the 15 s default. */
	certWatchOptions?: { intervalMs?: number; debounceMs?: number }
}

export interface RemoteBridgeStatus {
	running: boolean
	host?: string
	port?: number
	connectedDevices: number
}

interface SocketState {
	authenticated: boolean
	deviceId?: string
	deviceName?: string
	remoteAddress?: string
	requestIds: Set<string>
	alive: boolean
}

function rawDataToString(data: RawData): string {
	if (Buffer.isBuffer(data)) {
		return data.toString("utf8")
	}
	if (Array.isArray(data)) {
		return Buffer.concat(data).toString("utf8")
	}
	return Buffer.from(data).toString("utf8")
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
 */
export class RemoteBridge {
	private server?: https.Server
	private wss?: WebSocketServer
	private sockets = new Map<WebSocket, SocketState>()
	private heartbeat?: NodeJS.Timeout
	private config?: RemoteBridgeConfig
	private certWatcher?: CertWatcher

	constructor(private readonly deps: RemoteBridgeDeps) {}

	getStatus(): RemoteBridgeStatus {
		return {
			running: Boolean(this.server),
			host: this.config?.host,
			port: this.config?.port,
			connectedDevices: [...this.sockets.values()].filter((state) => state.authenticated).length,
		}
	}

	async start(config: RemoteBridgeConfig): Promise<void> {
		if (this.server) {
			throw new Error("Remote bridge is already armed")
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

	async stop(): Promise<void> {
		if (this.heartbeat) {
			clearInterval(this.heartbeat)
			this.heartbeat = undefined
		}
		if (this.certWatcher) {
			this.certWatcher.close()
			this.certWatcher = undefined
		}
		for (const ws of this.sockets.keys()) {
			try {
				ws.close(1001, "bridge disarmed")
			} catch {
				// socket already gone
			}
		}
		this.sockets.clear()

		const wss = this.wss
		this.wss = undefined
		if (wss) {
			await new Promise<void>((resolve) => wss.close(() => resolve()))
		}

		const server = this.server
		this.server = undefined
		this.config = undefined
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
				server.closeAllConnections?.()
			})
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

		// Static remote UI (built bundle). Same origin as /pair and /rpc, so the
		// browser client needs no CORS handling and can derive its URLs.
		if (req.method === "GET" && this.config?.uiDir) {
			const file = await readStaticUiFile(this.config.uiDir, pathname)
			if (file) {
				res.writeHead(200, {
					"Content-Type": file.contentType,
					"Content-Length": file.body.length,
					"Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=3600" : "no-store",
				})
				res.end(file.body)
				return
			}
			if (pathname === "/") {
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
		const state: SocketState = {
			authenticated: false,
			remoteAddress: req.socket.remoteAddress,
			requestIds: new Set(),
			alive: true,
		}
		this.sockets.set(ws, state)

		const helloTimer = setTimeout(() => {
			if (!state.authenticated) {
				this.send(ws, { type: "error", code: "unauthorized", message: "No hello received" })
				ws.close(CLOSE_UNAUTHORIZED, "hello timeout")
			}
		}, HELLO_TIMEOUT_MS)
		helloTimer.unref?.()

		ws.on("pong", () => {
			state.alive = true
		})
		ws.on("message", (data: RawData) => {
			void this.handleMessage(ws, state, rawDataToString(data))
		})
		ws.on("close", () => {
			clearTimeout(helloTimer)
			this.sockets.delete(ws)
			for (const requestId of state.requestIds) {
				this.deps.dispatch.cancelRequest(requestId)
			}
			state.requestIds.clear()
			if (state.authenticated) {
				void this.deps.audit.write("disconnect", {
					deviceId: state.deviceId,
					deviceName: state.deviceName,
					remoteAddress: state.remoteAddress,
				})
			}
			this.deps.onStatusChanged?.()
		})
		ws.on("error", (error: Error) => {
			Logger.warn(`[Remote] Socket error: ${error.message}`)
		})
	}

	private async handleMessage(ws: WebSocket, state: SocketState, raw: string): Promise<void> {
		const message = parseClientMessage(raw)
		if (!message) {
			this.send(ws, { type: "error", code: "bad_request", message: "Invalid message" })
			return
		}

		if (!state.authenticated) {
			if (message.type !== "hello") {
				this.send(ws, { type: "error", code: "unauthorized", message: "Authenticate with hello first" })
				ws.close(CLOSE_UNAUTHORIZED, "unauthenticated")
				return
			}
			const device = await this.deps.devices.verify(message.token)
			if (!device) {
				await this.deps.audit.write("auth_failed", { remoteAddress: state.remoteAddress })
				this.send(ws, { type: "error", code: "unauthorized", message: "Unknown device token" })
				ws.close(CLOSE_UNAUTHORIZED, "invalid token")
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
			this.send(ws, {
				type: "welcome",
				protocolVersion: REMOTE_PROTOCOL_VERSION,
				deviceId: device.id,
				deviceName: device.name,
				serverVersion: this.deps.serverVersion,
			})
			this.deps.onStatusChanged?.()
			return
		}

		switch (message.type) {
			case "ping":
				this.send(ws, { type: "pong" })
				return
			case "hello":
				this.send(ws, { type: "error", code: "bad_request", message: "Already authenticated" })
				return
			case "grpc_request_cancel": {
				const cancel = message.grpc_request_cancel
				state.requestIds.delete(cancel.request_id)
				await this.deps.audit.write("cancel", { deviceId: state.deviceId, requestId: cancel.request_id })
				await this.deps.dispatch.handleGrpcRequestCancel(this.postMessageFor(ws), cancel)
				return
			}
			case "grpc_request":
				await this.dispatchGrpcRequest(ws, state, message.grpc_request)
				return
		}
	}

	private async dispatchGrpcRequest(ws: WebSocket, state: SocketState, request: GrpcRequest): Promise<void> {
		if (!isRpcAllowed(request.service, request.method)) {
			await this.deps.audit.write("rpc_denied", {
				deviceId: state.deviceId,
				service: request.service,
				method: request.method,
				requestId: request.request_id,
			})
			this.send(ws, {
				type: "grpc_response",
				grpc_response: {
					error: `RPC not allowed from remote: ${request.service}.${request.method}`,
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
		})

		const respondWithError = (error: unknown) => {
			this.send(ws, {
				type: "grpc_response",
				grpc_response: {
					error: error instanceof Error ? error.message : String(error),
					request_id: request.request_id,
					is_streaming: false,
				},
			})
		}

		try {
			const controller = this.deps.getController()
			void this.deps.dispatch
				.handleGrpcRequest(controller, this.postMessageFor(ws), request)
				.catch(respondWithError)
				.finally(() => {
					if (!request.is_streaming) {
						state.requestIds.delete(request.request_id)
					}
				})
		} catch (error) {
			state.requestIds.delete(request.request_id)
			respondWithError(error)
		}
	}

	/** Adapts the webview postMessage channel to this socket. */
	private postMessageFor(ws: WebSocket): PostMessageToWebview {
		return async (message: ExtensionMessage) => {
			const grpcResponse = message?.grpc_response as GrpcResponse | undefined
			if (!grpcResponse) {
				return false
			}
			return this.send(ws, { type: "grpc_response", grpc_response: grpcResponse })
		}
	}

	private send(ws: WebSocket, message: RemoteServerMessage): boolean {
		if (ws.readyState !== WebSocket.OPEN) {
			return false
		}
		try {
			ws.send(JSON.stringify(message))
			return true
		} catch (error) {
			Logger.warn(`[Remote] Failed to send frame: ${error instanceof Error ? error.message : String(error)}`)
			return false
		}
	}

	private runHeartbeat(): void {
		for (const [ws, state] of this.sockets) {
			if (!state.alive) {
				ws.terminate()
				continue
			}
			state.alive = false
			try {
				ws.ping()
			} catch {
				// socket is going away; the close handler will clean up
			}
		}
	}
}
