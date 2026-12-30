import { afterEach, describe, expect, it, jest } from "bun:test"
import { HEARTBEAT_TIMEOUT_CODE, RemoteClient, type SocketLike } from "../remote-client"

/** A socket whose frames the test drives, with no network in the way. */
class FakeSocket implements SocketLike {
	readyState = 1
	sent: string[] = []
	closed?: { code?: number; reason?: string }
	private listeners = new Map<string, ((event: any) => void)[]>()

	send(data: string): void {
		this.sent.push(data)
	}

	close(code?: number, reason?: string): void {
		this.closed = { code, reason }
		this.readyState = 3
	}

	addEventListener(type: string, listener: (event: any) => void): void {
		const list = this.listeners.get(type) ?? []
		list.push(listener)
		this.listeners.set(type, list)
	}

	emit(type: string, event?: any): void {
		for (const listener of this.listeners.get(type) ?? []) {
			listener(event)
		}
	}

	/** Answer the handshake so the client starts its heartbeat. */
	handshake(): void {
		this.emit("open")
		this.emit("message", {
			data: JSON.stringify({
				type: "welcome",
				protocolVersion: 1,
				deviceId: "d1",
				deviceName: "Phone",
				serverVersion: "1.0.0",
			}),
		})
	}

	pings(): number {
		return this.sent.filter((frame) => JSON.parse(frame).type === "ping").length
	}
}

describe("RemoteClient heartbeat", () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	it("pings after a suspended tab wakes instead of dropping a healthy socket", async () => {
		jest.useFakeTimers()
		let socket!: FakeSocket
		class FakeCtor {
			constructor() {
				socket = new FakeSocket()
				return socket
			}
		}
		const client = new RemoteClient("https://host", "token", FakeCtor as any, {
			pingIntervalMs: 20_000,
			pongTimeoutMs: 45_000,
		})
		let closeInfo: { code: number; reason: string } | undefined
		client.onClose = (info) => {
			closeInfo = info
		}
		const welcome = client.connect()
		socket.handshake()
		await welcome

		// The tab was suspended for two minutes: iOS froze the timers, so no tick ran
		// while the wall clock jumped far past the pong timeout. The wake-up must ask
		// with a ping before judging the socket (the old code compared the stale
		// `lastPongAt` and tore down a healthy connection every time).
		jest.setSystemTime(Date.now() + 120_000)
		jest.advanceTimersByTime(20_000)
		expect(closeInfo).toBeUndefined()
		expect(socket.pings()).toBe(1)

		// The bridge answers the ping, so the socket is healthy and stays up.
		socket.emit("message", { data: JSON.stringify({ type: "pong" }) })
		jest.advanceTimersByTime(20_000)
		expect(closeInfo).toBeUndefined()
		expect(socket.pings()).toBe(2)
	})

	it("drops the socket when a ping stays unanswered past the timeout", async () => {
		jest.useFakeTimers()
		let socket!: FakeSocket
		class FakeCtor {
			constructor() {
				socket = new FakeSocket()
				return socket
			}
		}
		const client = new RemoteClient("https://host", "token", FakeCtor as any, {
			pingIntervalMs: 20_000,
			pongTimeoutMs: 45_000,
		})
		let closeInfo: { code: number; reason: string } | undefined
		client.onClose = (info) => {
			closeInfo = info
		}
		const welcome = client.connect()
		socket.handshake()
		await welcome

		// First tick sends the ping; nothing answers.
		jest.advanceTimersByTime(20_000)
		expect(closeInfo).toBeUndefined()
		expect(socket.pings()).toBe(1)
		// Still silent after the timeout (20s + 45s), so the socket is declared dead.
		jest.advanceTimersByTime(65_000)
		expect(closeInfo).toEqual({ code: HEARTBEAT_TIMEOUT_CODE, reason: "heartbeat timeout" })
	})
})

describe("RemoteClient requests", () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	function connectClient(timing?: { requestTimeoutMs?: number }) {
		let socket!: FakeSocket
		class FakeCtor {
			constructor() {
				socket = new FakeSocket()
				return socket
			}
		}
		const client = new RemoteClient("https://host", "token", FakeCtor as any, timing)
		const welcome = client.connect()
		socket.handshake()
		return { client, socket, welcome }
	}

	function requestFrame(socket: FakeSocket): any {
		return socket.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === "grpc_request")?.grpc_request
	}

	it("never reuses a request id after a reconnect", async () => {
		// The host keys its request registry by request id alone, and a socket's
		// close cancels every id that socket used. A client that restarted its own
		// counter let the previous socket's late close cancel the NEW socket's
		// state subscription: the app kept a healthy-looking socket and rendered
		// stale state for good.
		const first = connectClient()
		await first.welcome
		const firstRequest = first.client.request("cline.StateService", "getTaskMessages", {})
		first.socket.emit("close", { code: 1006, reason: "" })
		await expect(firstRequest).rejects.toThrow("Connection closed")
		const firstId = requestFrame(first.socket).request_id

		const second = connectClient()
		await second.welcome
		const secondRequest = second.client.request("cline.StateService", "getTaskMessages", {})
		second.socket.emit("close", { code: 1006, reason: "" })
		await expect(secondRequest).rejects.toThrow("Connection closed")
		const secondId = requestFrame(second.socket).request_id

		expect(secondId).not.toBe(firstId)
	})

	it("rejects a request the host never answers", async () => {
		// An unanswered request used to leave its promise unsettled forever, which
		// held the transcript sync's single-flight lock and froze the transcript.
		jest.useFakeTimers()
		const { client, socket, welcome } = connectClient({ requestTimeoutMs: 5_000 })
		await welcome
		const request = client.request("cline.StateService", "getTaskMessages", {})
		jest.advanceTimersByTime(5_000)
		await expect(request).rejects.toThrow(/timed out/)

		// A late answer for that id is dropped rather than resolving a settled
		// promise (or, worse, a later request that happened to reuse the id).
		const id = requestFrame(socket).request_id
		socket.emit("message", {
			data: JSON.stringify({ type: "grpc_response", grpc_response: { request_id: id, message: { ok: true } } }),
		})
	})

	it("keeps the answer to a request that does arrive in time", async () => {
		jest.useFakeTimers()
		const { client, socket, welcome } = connectClient({ requestTimeoutMs: 5_000 })
		await welcome
		const request = client.request("cline.StateService", "getTaskMessages", {})
		const id = requestFrame(socket).request_id
		socket.emit("message", {
			data: JSON.stringify({
				type: "grpc_response",
				grpc_response: { request_id: id, message: { messages: [], messageCount: 3 } },
			}),
		})
		await expect(request).resolves.toEqual({ messages: [], messageCount: 3 })
		// The timeout was cleared: advancing past it does nothing.
		jest.advanceTimersByTime(10_000)
	})
})

describe("RemoteClient in platform mode (ADR-0037)", () => {
	it("connects to the relay's own URL and sends no hello: the platform already authenticated this client", async () => {
		let socket!: FakeSocket
		let openedWith = ""
		class FakeCtor {
			constructor(url: string) {
				openedWith = url
				socket = new FakeSocket()
				return socket
			}
		}
		const relay = "wss://platform.example/code/relay?machine_id=m1&client_id=web-1&client_name=Chrome"
		const client = new RemoteClient(
			"https://platform.example",
			"",
			FakeCtor as any,
			{},
			{
				url: relay,
				preauthenticated: true,
			},
		)
		const welcome = client.connect()
		socket.emit("open")
		expect(socket.sent).toEqual([]) // no hello: nothing to introduce, no token to send
		socket.handshake() // the bridge answers welcome by itself
		await expect(welcome).resolves.toMatchObject({ deviceId: "d1" })
		expect(openedWith).toBe(relay)
		expect(client.rpcUrl).toBe(relay)
	})
})
