import type { RemoteSocket } from "../remote/socket"

/**
 * The relay of UI frames (P2a, ADR-0037): a platform client driving this
 * machine's conversations through the machine's own outbound tunnel.
 *
 * Nothing dials the workstation. The platform authenticates the human, checks
 * the machine is this owner's and live, and sends `relay_open` down the tunnel;
 * the extension opens a bridge session for that client and the two ends
 * exchange the very frames the local remote UI already speaks (`hello` /
 * `welcome`, `grpc_request` / `grpc_response`, cancel, ping, presence). The
 * platform is a carrier: it sees and may audit every frame, but what a client
 * may do is still decided here — the RPC allowlist (`src/remote/allowlist.ts`)
 * and the per-conversation remote-control switches (`src/remote/scope.ts`).
 *
 * The user's consent is the `clemlab-code.platform.relay` setting (off by
 * default): with it off the extension answers `relay_refused` to every
 * `relay_open` and advertises `relay: false` in its tunnel hello.
 */

/** A platform client id is a stable, opaque token the app generates (a UUID, a browser's stored id). */
const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Relayed clients this machine serves at once. Each is a view, a state subscription and its snapshots. */
export const MAX_RELAY_SESSIONS = 8

/** The frames a platform client may send through the relay (the remote bridge protocol, client side). */
const CLIENT_FRAME_TYPES = new Set(["hello", "grpc_request", "grpc_request_cancel", "ping", "presence"])

/** True for the frame types a relayed client is allowed to send (anything else is a protocol error). */
export function isRelayClientFrame(frame: unknown): boolean {
	if (!frame || typeof frame !== "object") {
		return false
	}
	const type = (frame as { type?: unknown }).type
	return typeof type === "string" && CLIENT_FRAME_TYPES.has(type)
}

/**
 * One relayed client, seen by the bridge as a socket.
 *
 * Outgoing frames become `relay_frame` on the tunnel; `deliver` hands a frame
 * from the platform to the bridge, exactly as a websocket's `message` event
 * would; `remoteClosed` is the platform telling us the client is gone.
 */
export class RelaySocket implements RemoteSocket {
	readonly transport = "platform" as const
	private open = true
	private messageListener?: (data: string) => void
	private closeListener?: () => void
	private closeNotified = false
	/** Set by the relay host: the bridge closed this session and it will never be used again. */
	onClosedByBridge?: () => void

	constructor(
		readonly connId: string,
		private readonly sendTunnelFrame: (frame: object) => boolean,
	) {}

	isOpen(): boolean {
		return this.open
	}

	/**
	 * The tunnel's own send is synchronous into a socket buffer the tunnel
	 * bounds, so there is no per-client queue to overflow here; backpressure is
	 * the platform's relay, which stops reading its client when its writes stall.
	 */
	bufferedAmount(): number {
		return 0
	}

	send(data: string, onSent: (error?: Error) => void): void {
		if (!this.open) {
			onSent(new Error("relay session closed"))
			return
		}
		let frame: unknown
		try {
			frame = JSON.parse(data)
		} catch {
			onSent(new Error("unserializable frame"))
			return
		}
		const sent = this.sendTunnelFrame({
			type: "relay_frame",
			conn_id: this.connId,
			frame: frame as Record<string, unknown>,
		})
		onSent(sent ? undefined : new Error("tunnel offline"))
	}

	/** The bridge closing the client (refusal, slow consumer, shutdown). */
	close(code = 1000, reason = ""): void {
		if (!this.open) {
			return
		}
		this.open = false
		this.sendTunnelFrame({ type: "relay_close", conn_id: this.connId, code, reason })
		this.notifyClose()
		// Told to the relay host, which drops the session it will never hear from again.
		this.onClosedByBridge?.()
	}

	terminate(): void {
		this.close(1001, "terminated")
	}

	onMessage(listener: (data: string) => void): void {
		this.messageListener = listener
	}

	onClose(listener: () => void): void {
		this.closeListener = listener
	}

	onPong(_listener: () => void): void {
		// no transport of its own to ping: the tunnel's heartbeat is the liveness
	}

	/** A frame from the platform for this client (a remote bridge protocol frame). */
	deliver(frame: unknown): void {
		if (!this.open) {
			return
		}
		this.messageListener?.(JSON.stringify(frame))
	}

	/** The platform says the client is gone (closed its socket, or the tunnel dropped). */
	remoteClosed(_code?: number, _reason?: string): void {
		if (!this.open) {
			return
		}
		this.open = false
		this.notifyClose()
	}

	private notifyClose(): void {
		if (this.closeNotified) {
			return
		}
		this.closeNotified = true
		this.closeListener?.()
	}
}

export interface PlatformRelayOptions {
	/** Sends one frame on the machine's tunnel; false when the tunnel is not online. */
	send: (frame: object) => boolean
	/** Whether the user lets platform clients drive this machine (`clemlab-code.platform.relay`). */
	enabled: () => boolean
	/** Hands an accepted client to the bridge; throws when there is no bridge to serve it. */
	open: (socket: RelaySocket, client: { clientId: string; clientName: string }) => void
	maxSessions?: number
}

/** Dispatches the tunnel's relay frames to the bridge sessions they belong to. */
export class PlatformRelay {
	private readonly sessions = new Map<string, RelaySocket>()
	private readonly maxSessions: number

	constructor(private readonly options: PlatformRelayOptions) {
		this.maxSessions = options.maxSessions ?? MAX_RELAY_SESSIONS
	}

	/** How many platform clients this machine is serving right now. */
	get size(): number {
		return this.sessions.size
	}

	/** Handles one frame from the platform. Unknown or malformed frames are ignored. */
	handleFrame(frame: Record<string, unknown>): void {
		const connId = typeof frame.conn_id === "string" ? frame.conn_id : undefined
		switch (frame.type) {
			case "relay_open":
				this.open(connId, frame)
				return
			case "relay_frame": {
				if (!connId) {
					return
				}
				const socket = this.sessions.get(connId)
				const inner = frame.frame
				if (socket && inner && typeof inner === "object") {
					socket.deliver(inner)
				}
				return
			}
			case "relay_close": {
				if (!connId) {
					return
				}
				const socket = this.sessions.get(connId)
				if (socket) {
					this.sessions.delete(connId)
					socket.remoteClosed(typeof frame.code === "number" ? frame.code : undefined, String(frame.reason ?? ""))
				}
				return
			}
		}
	}

	/** The tunnel dropped: every relayed client is gone with it. */
	reset(): void {
		const sockets = [...this.sessions.values()]
		this.sessions.clear()
		for (const socket of sockets) {
			socket.remoteClosed(1001, "tunnel closed")
		}
	}

	private open(connId: string | undefined, frame: Record<string, unknown>): void {
		if (!connId) {
			return
		}
		const refuse = (reason: string) => {
			this.options.send({ type: "relay_refused", conn_id: connId, reason })
		}
		if (!this.options.enabled()) {
			refuse("relay_disabled")
			return
		}
		const clientId = typeof frame.client_id === "string" ? frame.client_id : ""
		if (!CLIENT_ID_PATTERN.test(clientId)) {
			refuse("bad_client_id")
			return
		}
		if (this.sessions.size >= this.maxSessions) {
			refuse("too_many_sessions")
			return
		}
		const clientName =
			typeof frame.client_name === "string" && frame.client_name.trim()
				? frame.client_name.trim().slice(0, 120)
				: "Platform client"
		const socket = new RelaySocket(connId, this.options.send)
		socket.onClosedByBridge = () => {
			this.sessions.delete(connId)
		}
		this.sessions.set(connId, socket)
		// A session the bridge closes (refusal, slow consumer) is dropped here too,
		// so the map never holds a socket the bridge has already forgotten.
		try {
			this.options.open(socket, { clientId, clientName })
		} catch {
			this.sessions.delete(connId)
			refuse("bridge_unavailable")
			return
		}
		this.options.send({ type: "relay_open_ok", conn_id: connId })
	}
}
