import { CODE_TUNNEL_PATH, type TunnelClientMessage, type TunnelServerMessage } from "./protocol"
import { SOCKET_OPEN, type SocketFactory, type SocketLike } from "./socket"

export type TunnelStatus = "offline" | "connecting" | "online"

/** What the platform learns about this machine in `hello`. */
export interface TunnelIdentity {
	/** Stable per-machine id (a UUID kept in the extension's global state). */
	machineId: string
	label: string
	platform?: string
	version?: string
	/**
	 * Whether this machine accepts relayed platform clients (P2a, ADR-0037): the
	 * user's `clemlab-code.platform.relay` setting. The platform refuses to relay
	 * to a machine that did not say so here.
	 */
	relay?: boolean
}

export interface TunnelTiming {
	/** How long `hello` may go unanswered before the socket is abandoned (default 10 s). */
	helloTimeoutMs?: number
	/** How long a `ping` may go unanswered before the socket is declared dead (default 45 s). */
	pongTimeoutMs?: number
	/** First delay before a reconnect; doubles up to `reconnectMaxMs` (default 1 s, 30 s). */
	reconnectMinMs?: number
	reconnectMaxMs?: number
}

const HELLO_TIMEOUT_MS = 10_000
const PONG_TIMEOUT_MS = 45_000
const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 30_000

/**
 * The extension's outbound tunnel to the platform (`WS /code/v1/tunnel`).
 *
 * The workstation listens on nothing: this socket is the machine's presence and,
 * from P2, the carrier of the UI frames. Lifecycle: `start()` dials with the
 * personal access token, sends `hello`, and is `online` once the platform
 * answers `welcome` (which carries the heartbeat the platform wants). `ping` /
 * `pong` keeps it alive; a silent or failed socket is replaced after a backoff.
 * `stop()` ends it for good (extension deactivated, token cleared).
 */
export class CodeTunnel {
	private socket?: SocketLike
	private status: TunnelStatus = "offline"
	private stopped = true
	private pingTimer?: ReturnType<typeof setTimeout>
	private pongTimer?: ReturnType<typeof setTimeout>
	private helloTimer?: ReturnType<typeof setTimeout>
	private reconnectTimer?: ReturnType<typeof setTimeout>
	private reconnectDelayMs: number
	private pingSeq = 0
	private readonly helloTimeoutMs: number
	private readonly pongTimeoutMs: number
	private readonly reconnectMaxMs: number
	private readonly reconnectMinMs: number

	/** Fired on every status change: `online` means the platform accepted the hello. */
	onStatus?: (status: TunnelStatus) => void
	/** Fired when the platform closes with a 4xxx code: the credential will not work. */
	onRefused?: (code: number, reason: string) => void
	/** Fired for every frame the tunnel does not handle itself (`mirrored`, `error`): the transcript mirror's answers. */
	onFrame?: (frame: Record<string, unknown>) => void

	constructor(
		private readonly baseUrl: string,
		private readonly token: string,
		private readonly identity: TunnelIdentity,
		private readonly makeSocket: SocketFactory,
		timing: TunnelTiming = {},
	) {
		this.helloTimeoutMs = timing.helloTimeoutMs ?? HELLO_TIMEOUT_MS
		this.pongTimeoutMs = timing.pongTimeoutMs ?? PONG_TIMEOUT_MS
		this.reconnectMinMs = timing.reconnectMinMs ?? RECONNECT_MIN_MS
		this.reconnectMaxMs = timing.reconnectMaxMs ?? RECONNECT_MAX_MS
		this.reconnectDelayMs = this.reconnectMinMs
	}

	/** `ws(s)://<platform origin>/code/v1/tunnel`. */
	get tunnelUrl(): string {
		return `${this.baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "")}${CODE_TUNNEL_PATH}`
	}

	getStatus(): TunnelStatus {
		return this.status
	}

	/** Sends a frame on the open socket; false when the tunnel is not online (the caller retries when it is). */
	sendFrame(frame: object): boolean {
		if (this.status !== "online" || !this.socket) {
			return false
		}
		this.send(this.socket, frame as TunnelClientMessage)
		return true
	}

	/**
	 * Sends a frame that is already serialized, untouched.
	 *
	 * The relay's hot path: a bridge frame (a state snapshot, a transcript page, a
	 * streaming partial) is a JSON object the bridge has just stringified, and the
	 * envelope around it is a constant prefix and one brace — splicing it in costs
	 * no parse and no second stringify of the frame. False when the tunnel is not
	 * online or its socket is not open, so the caller can report the frame unsent.
	 */
	sendRaw(json: string): boolean {
		const socket = this.socket
		if (this.status !== "online" || !socket || socket.readyState !== SOCKET_OPEN) {
			return false
		}
		try {
			socket.send(json)
			return true
		} catch {
			// the close handler will notice and reconnect
			return false
		}
	}

	/**
	 * Bytes queued on the socket for the platform but not yet written. The tunnel is
	 * one pipe for every relayed client, so this is the whole pipe's backlog: a
	 * platform that stops reading shows up here, and the bridge sheds the client
	 * instead of letting the extension host's memory grow.
	 */
	bufferedAmount(): number {
		return this.socket?.bufferedAmount?.() ?? 0
	}

	/** Dials and keeps dialing until `stop()`. Idempotent. */
	start(): void {
		if (!this.stopped) {
			return
		}
		this.stopped = false
		this.reconnectDelayMs = this.reconnectMinMs
		this.connect()
	}

	/** Closes the socket and cancels every timer. Idempotent. */
	stop(): void {
		this.stopped = true
		this.clearTimers()
		const socket = this.socket
		this.socket = undefined
		if (socket) {
			try {
				socket.close(1000, "stopped")
			} catch {
				// a socket that is already gone needs no close
			}
		}
		this.setStatus("offline")
	}

	private connect(): void {
		this.clearTimers()
		this.setStatus("connecting")
		let socket: SocketLike
		try {
			socket = this.makeSocket(this.tunnelUrl, { Authorization: `Bearer ${this.token}` })
		} catch {
			this.scheduleReconnect()
			return
		}
		this.socket = socket
		let welcomed = false

		socket.onOpen(() => {
			if (this.socket !== socket) {
				return
			}
			this.send(socket, { type: "hello", ...this.helloFrame() })
			this.helloTimer = setTimeout(() => {
				if (!welcomed) {
					this.drop(socket, 4000, "hello timeout")
				}
			}, this.helloTimeoutMs)
		})

		socket.onMessage((raw) => {
			if (this.socket !== socket) {
				return
			}
			let message: TunnelServerMessage
			try {
				message = JSON.parse(raw) as TunnelServerMessage
			} catch {
				return
			}
			if (message.type === "welcome") {
				welcomed = true
				this.clearHelloTimer()
				this.setStatus("online")
				this.reconnectDelayMs = this.reconnectMinMs
				this.startHeartbeat(socket, message.heartbeat_s)
			} else if (message.type === "pong") {
				this.clearPongTimer()
			} else {
				this.onFrame?.(message as unknown as Record<string, unknown>)
			}
		})

		socket.onError(() => {
			// `close` always follows an error on a WebSocket; reconnecting is decided there.
		})

		socket.onClose((code, reason) => {
			if (this.socket !== socket) {
				return
			}
			this.socket = undefined
			this.clearTimers()
			this.setStatus("offline")
			if (this.stopped) {
				return
			}
			// 4xxx is the platform refusing this credential (4401 unauthenticated,
			// 4403 not allowed): reconnecting with the same token only repeats it.
			if (code >= 4000 && code < 5000) {
				this.stopped = true
				this.onRefused?.(code, reason)
				return
			}
			this.scheduleReconnect()
		})
	}

	private helloFrame(): { machine_id: string; label: string; platform?: string; version?: string; relay?: boolean } {
		const frame: { machine_id: string; label: string; platform?: string; version?: string; relay?: boolean } = {
			machine_id: this.identity.machineId,
			label: this.identity.label,
		}
		if (this.identity.platform) {
			frame.platform = this.identity.platform
		}
		if (this.identity.version) {
			frame.version = this.identity.version
		}
		if (this.identity.relay) {
			frame.relay = true
		}
		return frame
	}

	/**
	 * Pings on the platform's own heartbeat interval and declares the socket dead
	 * when a ping goes unanswered: a workstation that lost its network keeps a
	 * half-open socket for a long time otherwise, and the platform would go on
	 * reporting the machine as live.
	 */
	private startHeartbeat(socket: SocketLike, heartbeatSeconds: number): void {
		const intervalMs = Math.max(1_000, Math.round((heartbeatSeconds || 20) * 1000))
		const tick = () => {
			if (this.socket !== socket || this.stopped) {
				return
			}
			this.send(socket, { type: "ping", n: ++this.pingSeq })
			this.pongTimer = setTimeout(() => this.drop(socket, 4001, "heartbeat timeout"), this.pongTimeoutMs)
			this.pingTimer = setTimeout(tick, intervalMs)
		}
		this.pingTimer = setTimeout(tick, intervalMs)
	}

	private send(socket: SocketLike, message: TunnelClientMessage): void {
		if (socket.readyState !== SOCKET_OPEN) {
			return
		}
		try {
			socket.send(JSON.stringify(message))
		} catch {
			// the close handler will notice and reconnect
		}
	}

	/** Abandons a socket we consider dead; its `close` event drives the reconnect. */
	private drop(socket: SocketLike, code: number, reason: string): void {
		this.clearTimers()
		try {
			socket.close(code, reason)
		} catch {
			// already closed
		}
	}

	private scheduleReconnect(): void {
		if (this.stopped) {
			return
		}
		const delay = this.reconnectDelayMs
		this.reconnectDelayMs = Math.min(this.reconnectMaxMs, Math.max(delay * 2, 1))
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined
			if (!this.stopped) {
				this.connect()
			}
		}, delay)
	}

	private setStatus(next: TunnelStatus): void {
		if (this.status === next) {
			return
		}
		this.status = next
		this.onStatus?.(next)
	}

	private clearHelloTimer(): void {
		if (this.helloTimer) {
			clearTimeout(this.helloTimer)
			this.helloTimer = undefined
		}
	}

	private clearPongTimer(): void {
		if (this.pongTimer) {
			clearTimeout(this.pongTimer)
			this.pongTimer = undefined
		}
	}

	private clearTimers(): void {
		this.clearHelloTimer()
		this.clearPongTimer()
		if (this.pingTimer) {
			clearTimeout(this.pingTimer)
			this.pingTimer = undefined
		}
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer)
			this.reconnectTimer = undefined
		}
	}
}
