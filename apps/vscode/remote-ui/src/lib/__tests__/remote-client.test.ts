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
