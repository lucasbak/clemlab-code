import type { UploadResponse } from "../remote/protocol"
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

/**
 * Attachments from a platform client (P2b, ADR-0038). A platform client has no
 * path to the host's listener, so the platform carries the bytes down the tunnel
 * in `relay_upload_begin` / `relay_upload_chunk` / `relay_upload_end` frames and
 * the host stores the file exactly where a paired device's upload lands.
 */
export const MAX_RELAY_UPLOAD_BYTES = 8 * 1024 * 1024
/** Uploads in flight at once; more are refused rather than buffered. */
const MAX_PENDING_UPLOADS = 4
/** A partial upload silent for this long is dropped (the platform gives up after 45 s). */
const PENDING_UPLOAD_TTL_MS = 60_000

interface PendingUpload {
	name: string
	mime?: string
	size?: number
	chunks: Buffer[]
	bytes: number
	at: number
}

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
 * The tunnel as a relayed client sees it: where its frames leave, and how full the
 * pipe is. `sendRaw` is the hot path (a bridge frame is a JSON object the bridge has
 * just serialized: it is spliced into the envelope as it is, with no parse and no
 * second stringify); `send` stays for the frames this module builds itself.
 */
export interface RelayPipe {
	/** Sends one frame on the machine's tunnel; false when the tunnel is not online. */
	send: (frame: object) => boolean
	/** Sends an already-serialized frame; absent when the transport has no raw path. */
	sendRaw?: (json: string) => boolean
	/** Bytes queued for the platform but not yet written (the tunnel is shared by every relayed client). */
	bufferedAmount?: () => number
}

/** True when the string is a JSON object as `JSON.stringify` writes one: `{…}`. */
function isJsonObject(data: string): boolean {
	return data.length >= 2 && data.charCodeAt(0) === 0x7b && data.charCodeAt(data.length - 1) === 0x7d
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
	/** The envelope around a bridge frame: its JSON is spliced in after this prefix and one brace. */
	private readonly envelopePrefix: string
	/** Set by the relay host: the bridge closed this session and it will never be used again. */
	onClosedByBridge?: () => void

	constructor(
		readonly connId: string,
		private readonly pipe: RelayPipe,
	) {
		this.envelopePrefix = `{"type":"relay_frame","conn_id":${JSON.stringify(connId)},"frame":`
	}

	isOpen(): boolean {
		return this.open
	}

	/**
	 * The tunnel's own backlog: it is one socket for every relayed client, so this is
	 * the shared pipe's queued bytes rather than this client's share. A platform that
	 * stops reading the tunnel shows up here, and the bridge then sheds this client
	 * (1013, "slow consumer") instead of queueing snapshots until the host's heap runs
	 * out — the same rule a paired device on the local listener gets.
	 */
	bufferedAmount(): number {
		return this.pipe.bufferedAmount?.() ?? 0
	}

	send(data: string, onSent: (error?: Error) => void): void {
		if (!this.open) {
			onSent(new Error("relay session closed"))
			return
		}
		// The bridge hands us a JSON object it has just serialized: splice it into the
		// envelope. Parsing a state snapshot or a transcript page only to stringify it
		// again would cost two full passes over every frame.
		if (this.pipe.sendRaw && isJsonObject(data)) {
			onSent(this.pipe.sendRaw(`${this.envelopePrefix}${data}}`) ? undefined : new Error("tunnel offline"))
			return
		}
		let frame: unknown
		try {
			frame = JSON.parse(data)
		} catch {
			onSent(new Error("unserializable frame"))
			return
		}
		const sent = this.pipe.send({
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
		this.pipe.send({ type: "relay_close", conn_id: this.connId, code, reason })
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
	/** Sends an already-serialized frame (the relay's hot path: bridge frames go out untouched). */
	sendRaw?: (json: string) => boolean
	/** Bytes queued on the tunnel for the platform but not yet written (backpressure). */
	bufferedAmount?: () => number
	/** Whether the user lets platform clients drive this machine (`clemlab-code.platform.relay`). */
	enabled: () => boolean
	/** Hands an accepted client to the bridge; throws when there is no bridge to serve it. */
	open: (socket: RelaySocket, client: { clientId: string; clientName: string }) => void
	/** Stores one attachment a platform client sent (P2b): the host's own upload path, on the host's disk. */
	store?: (name: string, mime: string | undefined, body: Buffer) => Promise<UploadResponse>
	maxSessions?: number
}

/** Dispatches the tunnel's relay frames to the bridge sessions they belong to. */
export class PlatformRelay {
	private readonly sessions = new Map<string, RelaySocket>()
	private readonly pendingUploads = new Map<string, PendingUpload>()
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
			case "relay_upload_begin":
				this.beginUpload(frame)
				return
			case "relay_upload_chunk":
				this.chunkUpload(frame)
				return
			case "relay_upload_end":
				void this.endUpload(frame)
				return
		}
	}

	/** The tunnel dropped: every relayed client is gone with it, and so is any half-received upload. */
	reset(): void {
		const sockets = [...this.sessions.values()]
		this.sessions.clear()
		this.pendingUploads.clear()
		for (const socket of sockets) {
			socket.remoteClosed(1001, "tunnel closed")
		}
	}

	// ---------------------------------------------------------------- attachments (P2b, ADR-0038)

	private refuseUpload(reqId: string, message: string): void {
		this.options.send({ type: "relay_upload_error", req_id: reqId, message })
	}

	private beginUpload(frame: Record<string, unknown>): void {
		const reqId = typeof frame.req_id === "string" ? frame.req_id : ""
		if (!reqId) {
			return
		}
		const now = Date.now()
		for (const [id, pending] of this.pendingUploads) {
			if (now - pending.at > PENDING_UPLOAD_TTL_MS) {
				this.pendingUploads.delete(id)
			}
		}
		if (!this.options.store) {
			this.refuseUpload(reqId, "This machine cannot receive attachments.")
			return
		}
		if (this.pendingUploads.size >= MAX_PENDING_UPLOADS) {
			this.refuseUpload(reqId, "Too many uploads are in flight.")
			return
		}
		const size = typeof frame.size === "number" ? frame.size : undefined
		if (size !== undefined && (size <= 0 || size > MAX_RELAY_UPLOAD_BYTES)) {
			this.refuseUpload(reqId, "The file is too large.")
			return
		}
		this.pendingUploads.set(reqId, {
			name: typeof frame.name === "string" ? frame.name.slice(0, 200) : "",
			mime: typeof frame.mime === "string" ? frame.mime.slice(0, 120) : undefined,
			size,
			chunks: [],
			bytes: 0,
			at: now,
		})
	}

	private chunkUpload(frame: Record<string, unknown>): void {
		const reqId = typeof frame.req_id === "string" ? frame.req_id : ""
		const pending = this.pendingUploads.get(reqId)
		if (!pending || typeof frame.data !== "string") {
			return
		}
		const chunk = Buffer.from(frame.data, "base64")
		pending.at = Date.now()
		if (pending.bytes + chunk.length > MAX_RELAY_UPLOAD_BYTES) {
			this.pendingUploads.delete(reqId)
			this.refuseUpload(reqId, "The file is too large.")
			return
		}
		pending.chunks.push(chunk)
		pending.bytes += chunk.length
	}

	private async endUpload(frame: Record<string, unknown>): Promise<void> {
		const reqId = typeof frame.req_id === "string" ? frame.req_id : ""
		const pending = this.pendingUploads.get(reqId)
		if (!pending) {
			return
		}
		this.pendingUploads.delete(reqId)
		const store = this.options.store
		if (!store) {
			this.refuseUpload(reqId, "This machine cannot receive attachments.")
			return
		}
		const body = Buffer.concat(pending.chunks)
		if (body.length === 0) {
			this.refuseUpload(reqId, "The upload was empty.")
			return
		}
		if (pending.size !== undefined && pending.size !== body.length) {
			this.refuseUpload(reqId, "The upload was cut short.")
			return
		}
		try {
			const upload = await store(pending.name, pending.mime, body)
			this.options.send({ type: "relay_upload_ok", req_id: reqId, upload })
		} catch (error) {
			this.refuseUpload(reqId, error instanceof Error ? error.message : "Could not store the uploaded file.")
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
		const socket = new RelaySocket(connId, {
			send: this.options.send,
			sendRaw: this.options.sendRaw,
			bufferedAmount: this.options.bufferedAmount,
		})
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
