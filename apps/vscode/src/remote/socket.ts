import { type RawData, WebSocket } from "ws"

/**
 * What the remote bridge needs from a connection.
 *
 * The bridge's logic — hello, the RPC allowlist, the per-conversation switches,
 * per-device views, the partial stream, backpressure — is the same whatever
 * carries the frames. A local paired device arrives on the bridge's own HTTPS
 * listener (`WebSocketTransport`); a platform client arrives through the
 * machine's outbound tunnel (`RelaySocket` in `src/platform/relay.ts`, P2a).
 * Both implement this interface, so `RemoteBridge` serves them identically.
 */
export interface RemoteSocket {
	/** Where the connection came from: the local listener or a platform relay. */
	readonly transport: "local" | "platform"
	isOpen(): boolean
	/** Bytes queued for the peer but not yet written (backpressure). */
	bufferedAmount(): number
	send(data: string, onSent: (error?: Error) => void): void
	close(code?: number, reason?: string): void
	terminate(): void
	onMessage(listener: (data: string) => void): void
	onClose(listener: () => void): void
	onPong(listener: () => void): void
	/** Keepalive probe; a transport without one of its own leaves this undefined. */
	ping?(): void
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

/** A websocket from the bridge's own HTTPS listener. */
export class WebSocketTransport implements RemoteSocket {
	readonly transport = "local" as const

	constructor(private readonly ws: WebSocket) {}

	isOpen(): boolean {
		return this.ws.readyState === WebSocket.OPEN
	}

	bufferedAmount(): number {
		return typeof this.ws.bufferedAmount === "number" ? this.ws.bufferedAmount : 0
	}

	send(data: string, onSent: (error?: Error) => void): void {
		this.ws.send(data, (error?: Error) => onSent(error))
	}

	close(code?: number, reason?: string): void {
		this.ws.close(code, reason)
	}

	terminate(): void {
		this.ws.terminate()
	}

	onMessage(listener: (data: string) => void): void {
		this.ws.on("message", (data: RawData) => listener(rawDataToString(data)))
	}

	onClose(listener: () => void): void {
		this.ws.on("close", () => listener())
	}

	onPong(listener: () => void): void {
		this.ws.on("pong", () => listener())
	}

	ping(): void {
		this.ws.ping()
	}
}
