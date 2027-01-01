import { WebSocket } from "ws"

/** ReadyState value of an open socket (browser and `ws` alike). */
export const SOCKET_OPEN = 1

/**
 * The slice of a WebSocket the tunnel needs, with listeners as plain callbacks
 * so tests can drive a fake socket without an event loop of their own.
 */
export interface SocketLike {
	readonly readyState: number
	/** Bytes queued for the peer but not yet written (backpressure); absent when the socket does not say. */
	bufferedAmount?(): number
	send(data: string): void
	close(code?: number, reason?: string): void
	onOpen(listener: () => void): void
	onMessage(listener: (data: string) => void): void
	onClose(listener: (code: number, reason: string) => void): void
	onError(listener: (error: Error) => void): void
}

/** Opens a socket at `url` with extra handshake headers (`Authorization`). */
export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike

/** The extension host's socket: the `ws` package, which (unlike the global WebSocket) sends headers. */
export const nodeSocket: SocketFactory = (url, headers) => {
	const ws = new WebSocket(url, { headers })
	return {
		get readyState() {
			return ws.readyState
		},
		bufferedAmount: () => ws.bufferedAmount,
		send: (data) => ws.send(data),
		close: (code, reason) => ws.close(code, reason),
		onOpen: (listener) => ws.on("open", () => listener()),
		onMessage: (listener) => ws.on("message", (raw) => listener(typeof raw === "string" ? raw : raw.toString("utf8"))),
		onClose: (listener) => ws.on("close", (code, reason) => listener(code, reason.toString())),
		onError: (listener) => ws.on("error", (error) => listener(error)),
	}
}
