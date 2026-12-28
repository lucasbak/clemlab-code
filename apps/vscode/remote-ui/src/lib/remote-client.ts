import type { GrpcRequest, GrpcResponse, RemoteServerMessage } from "./protocol"

export class UnauthorizedError extends Error {
	constructor(message = "This device is not paired with the bridge") {
		super(message)
		this.name = "UnauthorizedError"
	}
}

export interface WelcomeInfo {
	protocolVersion: number
	deviceId: string
	deviceName: string
	serverVersion: string
	/** VAPID public key for Web Push; absent when the host has no push service. */
	pushPublicKey?: string
}

export interface StreamHandlers<T = any> {
	onMessage: (message: T) => void
	onError?: (error: Error) => void
	onComplete?: () => void
}

/** Minimal structural WebSocket type so the client runs in browsers and Bun alike. */
export interface SocketLike {
	readyState: number
	send(data: string): void
	close(code?: number, reason?: string): void
	addEventListener(type: string, listener: (event: any) => void): void
}

export type SocketCtor = new (url: string) => SocketLike

export interface RemoteClientTiming {
	/** Interval between client `ping` frames (default 20s). */
	pingIntervalMs?: number
	/** How long a socket may go without a `pong` before it is declared dead (default 45s). */
	pongTimeoutMs?: number
}

const SOCKET_OPEN = 1
const PING_INTERVAL_MS = 20_000
const PONG_TIMEOUT_MS = 45_000
/** Custom close code reported when the heartbeat expires (not a protocol code). */
export const HEARTBEAT_TIMEOUT_CODE = 4001

/**
 * WebSocket client for the Clemlab Code remote bridge.
 *
 * Lifecycle: `connect()` opens `/rpc`, sends `hello` with the device token and
 * resolves once the bridge answers `welcome`. Requests are matched to
 * responses by `request_id`, exactly like the webview does over postMessage.
 */
export class RemoteClient {
	private socket?: SocketLike
	private requestCounter = 1
	private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>()
	private streams = new Map<string, StreamHandlers>()
	private pingTimer?: ReturnType<typeof setInterval>
	private closedByUs = false
	/** When the oldest unanswered `ping` was sent; 0 when none is outstanding. */
	private pingSentAt = 0
	private readonly pingIntervalMs: number
	private readonly pongTimeoutMs: number

	/** Fired when the socket closes after a successful connect (revocation, network loss, disarm). */
	onClose?: (info: { code: number; reason: string }) => void
	/** Fired for transport-level errors that happen after the handshake. */
	onError?: (error: Error) => void

	constructor(
		private readonly baseUrl: string,
		private readonly token: string,
		private readonly SocketImpl: SocketCtor = (globalThis as any).WebSocket,
		timing: RemoteClientTiming = {},
	) {
		this.pingIntervalMs = timing.pingIntervalMs ?? PING_INTERVAL_MS
		this.pongTimeoutMs = timing.pongTimeoutMs ?? PONG_TIMEOUT_MS
	}

	get rpcUrl(): string {
		return `${this.baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "")}/rpc`
	}

	connect(timeoutMs = 10_000): Promise<WelcomeInfo> {
		const socket = new this.SocketImpl(this.rpcUrl)
		this.socket = socket
		this.closedByUs = false

		return new Promise<WelcomeInfo>((resolve, reject) => {
			let settled = false
			const finish = (fn: () => void) => {
				if (settled) {
					return
				}
				settled = true
				clearTimeout(timer)
				fn()
			}
			const timer = setTimeout(
				() => finish(() => reject(new Error("Timed out waiting for the bridge to answer"))),
				timeoutMs,
			)

			socket.addEventListener("open", () => {
				socket.send(JSON.stringify({ type: "hello", token: this.token }))
			})

			socket.addEventListener("message", (event: any) => {
				const message = parseServerMessage(event?.data)
				if (!message) {
					return
				}
				if (message.type === "welcome") {
					this.pingSentAt = 0
					this.startPing(socket)
					finish(() =>
						resolve({
							protocolVersion: message.protocolVersion,
							deviceId: message.deviceId,
							deviceName: message.deviceName,
							serverVersion: message.serverVersion,
							pushPublicKey: typeof message.pushPublicKey === "string" ? message.pushPublicKey : undefined,
						}),
					)
					return
				}
				if (message.type === "pong") {
					this.pingSentAt = 0
					return
				}
				if (message.type === "error") {
					if (!settled) {
						finish(() =>
							reject(
								message.code === "unauthorized"
									? new UnauthorizedError(message.message)
									: new Error(message.message),
							),
						)
					} else {
						this.onError?.(new Error(message.message))
					}
					return
				}
				if (message.type === "grpc_response") {
					this.handleResponse(message.grpc_response)
				}
			})

			socket.addEventListener("error", () => {
				finish(() => reject(new Error(`Could not reach ${this.baseUrl}`)))
			})

			socket.addEventListener("close", (event: any) => {
				const code = typeof event?.code === "number" ? event.code : 1006
				const reason = typeof event?.reason === "string" ? event.reason : ""
				this.stopPing()
				this.rejectAll(new Error(`Connection closed (${code})${reason ? `: ${reason}` : ""}`))
				finish(() =>
					reject(
						code === 4401
							? new UnauthorizedError(reason || "This device was revoked")
							: new Error(`Connection closed (${code})`),
					),
				)
				if (!this.closedByUs && this.socket === socket) {
					this.socket = undefined
					this.onClose?.({ code, reason })
				}
			})
		})
	}

	/** Sends a unary request and resolves with the decoded response message. */
	request(service: string, method: string, message: unknown): Promise<any> {
		const request_id = this.allocateRequestId()
		return new Promise((resolve, reject) => {
			if (!this.isOpen()) {
				reject(new Error("Not connected to the bridge"))
				return
			}
			this.pending.set(request_id, { resolve, reject })
			this.send({ service, method, message, request_id, is_streaming: false })
		})
	}

	/** Tells the bridge whether this app is on screen (it suppresses push while visible). */
	setPresence(visible: boolean): void {
		this.sendRaw({ type: "presence", visible })
	}

	/** Starts a streaming request. Returns a function that cancels the stream. */
	stream(service: string, method: string, message: unknown, handlers: StreamHandlers): () => void {
		const request_id = this.allocateRequestId()
		if (!this.isOpen()) {
			handlers.onError?.(new Error("Not connected to the bridge"))
			return () => {}
		}
		this.streams.set(request_id, handlers)
		this.send({ service, method, message, request_id, is_streaming: true })
		return () => {
			if (!this.streams.delete(request_id)) {
				return
			}
			this.sendRaw({ type: "grpc_request_cancel", grpc_request_cancel: { request_id } })
		}
	}

	private isOpen(): boolean {
		return Boolean(this.socket && this.socket.readyState === SOCKET_OPEN)
	}

	close(): void {
		this.closedByUs = true
		this.stopPing()
		const socket = this.socket
		this.socket = undefined
		this.rejectAll(new Error("Disconnected"))
		try {
			socket?.close(1000, "client disconnect")
		} catch {
			// socket already gone
		}
	}

	private allocateRequestId(): string {
		return `c${this.requestCounter++}`
	}

	private send(request: GrpcRequest): void {
		this.sendRaw({ type: "grpc_request", grpc_request: request })
	}

	private sendRaw(frame: unknown): void {
		const socket = this.socket
		if (!socket || socket.readyState !== SOCKET_OPEN) {
			return
		}
		socket.send(JSON.stringify(frame))
	}

	private handleResponse(response: GrpcResponse): void {
		const pending = this.pending.get(response.request_id)
		if (pending) {
			this.pending.delete(response.request_id)
			if (response.error) {
				pending.reject(new Error(response.error))
			} else {
				pending.resolve(response.message ?? null)
			}
			return
		}
		const stream = this.streams.get(response.request_id)
		if (!stream) {
			return
		}
		if (response.error) {
			this.streams.delete(response.request_id)
			stream.onError?.(new Error(response.error))
			return
		}
		stream.onMessage(response.message)
		if (response.is_streaming === false) {
			this.streams.delete(response.request_id)
			stream.onComplete?.()
		}
	}

	private rejectAll(error: Error): void {
		for (const [, pending] of this.pending) {
			pending.reject(error)
		}
		this.pending.clear()
		for (const [, stream] of this.streams) {
			stream.onError?.(error)
		}
		this.streams.clear()
	}

	private startPing(socket: SocketLike): void {
		this.stopPing()
		this.pingSentAt = 0
		this.pingTimer = setInterval(() => {
			if (socket.readyState !== SOCKET_OPEN) {
				return
			}
			const now = Date.now()
			if (this.pingSentAt > 0) {
				// A ping is already in flight: only silence past the timeout means the
				// socket is half-open (iOS backgrounded the tab, network changed, ...).
				// Report it as a close so the app reconnects instead of waiting forever.
				if (now - this.pingSentAt > this.pongTimeoutMs) {
					this.dropSocket(socket, { code: HEARTBEAT_TIMEOUT_CODE, reason: "heartbeat timeout" })
				}
				return
			}
			// Ping first and judge on the ANSWER: a tab that was suspended (iOS
			// freezes timers) wakes with its last pong older than any timeout, and
			// dropping the socket on that alone tore down a healthy connection every
			// time the phone came back. Now the wake-up sends a ping and only a ping
			// that stays unanswered for `pongTimeoutMs` is a dead socket.
			this.pingSentAt = now
			socket.send(JSON.stringify({ type: "ping" }))
		}, this.pingIntervalMs)
	}

	private dropSocket(socket: SocketLike, info: { code: number; reason: string }): void {
		if (this.socket !== socket) {
			return
		}
		this.stopPing()
		this.socket = undefined
		this.rejectAll(new Error(info.reason))
		try {
			socket.close(info.code, info.reason)
		} catch {
			// socket already gone
		}
		this.onClose?.(info)
	}

	private stopPing(): void {
		if (this.pingTimer) {
			clearInterval(this.pingTimer)
			this.pingTimer = undefined
		}
	}
}

function parseServerMessage(raw: unknown): RemoteServerMessage | null {
	if (typeof raw !== "string") {
		return null
	}
	try {
		const parsed = JSON.parse(raw)
		if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
			return null
		}
		return parsed as RemoteServerMessage
	} catch {
		return null
	}
}
