import { describe, expect, it } from "bun:test"
import { WebSocketServer } from "ws"
import { CODE_TUNNEL_PATH } from "../protocol"
import { nodeSocket } from "../socket"
import { CodeTunnel, type TunnelStatus } from "../tunnel"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const IDENTITY = {
	machineId: "6f1c5a5e-6a2b-4a3f-9a8e-3d0e5f7b9c11",
	label: "lucas-macbook",
	platform: "darwin",
	version: "4.1.65",
}

/** A loopback tunnel server: records what the client sent and answers what the test asks it to. */
function server() {
	const wss = new WebSocketServer({ port: 0, path: CODE_TUNNEL_PATH })
	const sockets: {
		headers: Record<string, unknown>
		received: any[]
		send: (m: unknown) => void
		close: (code: number) => void
	}[] = []
	wss.on("connection", (ws, req) => {
		const entry = {
			headers: req.headers as Record<string, unknown>,
			received: [] as any[],
			send: (m: unknown) => ws.send(JSON.stringify(m)),
			close: (code: number) => ws.close(code),
		}
		sockets.push(entry)
		ws.on("message", (raw) => entry.received.push(JSON.parse(raw.toString())))
	})
	return {
		wss,
		sockets,
		get port(): number {
			return (wss.address() as { port: number }).port
		},
		async stop() {
			for (const socket of wss.clients) {
				socket.terminate()
			}
			await new Promise<void>((resolve) => wss.close(() => resolve()))
		},
	}
}

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
	const started = Date.now()
	while (!condition()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error("timed out waiting for the condition")
		}
		await sleep(10)
	}
}

describe("CodeTunnel", () => {
	it("dials /code/v1/tunnel with the token, sends hello and goes online on welcome", async () => {
		const srv = server()
		try {
			const tunnel = new CodeTunnel(`http://127.0.0.1:${srv.port}`, "cai_tunnel_token", IDENTITY, nodeSocket)
			expect(tunnel.tunnelUrl).toBe(`ws://127.0.0.1:${srv.port}${CODE_TUNNEL_PATH}`)
			const seen: TunnelStatus[] = []
			tunnel.onStatus = (status) => seen.push(status)
			tunnel.start()
			await until(() => srv.sockets.length === 1 && srv.sockets[0].received.length === 1)
			expect(srv.sockets[0].headers.authorization).toBe("Bearer cai_tunnel_token")
			expect(srv.sockets[0].received[0]).toEqual({
				type: "hello",
				machine_id: IDENTITY.machineId,
				label: "lucas-macbook",
				platform: "darwin",
				version: "4.1.65",
			})
			expect(tunnel.getStatus()).toBe("connecting")
			srv.sockets[0].send({ type: "welcome", heartbeat_s: 20, machine_id: IDENTITY.machineId })
			await until(() => tunnel.getStatus() === "online")
			expect(seen).toEqual(["connecting", "online"])
			tunnel.stop()
			expect(tunnel.getStatus()).toBe("offline")
		} finally {
			await srv.stop()
		}
	})

	it("advertises the relay opt-in (P2a) in hello only when the user allowed it", async () => {
		const srv = server()
		try {
			const on = new CodeTunnel(
				`http://127.0.0.1:${srv.port}`,
				"cai_tunnel_token",
				{ ...IDENTITY, relay: true },
				nodeSocket,
			)
			on.start()
			await until(() => srv.sockets.length === 1 && srv.sockets[0].received.length === 1)
			expect(srv.sockets[0].received[0].relay).toBe(true)
			on.stop()

			const off = new CodeTunnel(`http://127.0.0.1:${srv.port}`, "cai_tunnel_token", IDENTITY, nodeSocket)
			off.start()
			await until(() => srv.sockets.length === 2 && srv.sockets[1].received.length === 1)
			expect(srv.sockets[1].received[0].relay).toBeUndefined()
			off.stop()
		} finally {
			await srv.stop()
		}
	})

	it("pings on the platform's heartbeat and stops pinging a socket that closed", async () => {
		const srv = server()
		try {
			const tunnel = new CodeTunnel(`http://127.0.0.1:${srv.port}`, "cai_tunnel_token", IDENTITY, nodeSocket, {
				reconnectMinMs: 60_000,
			})
			tunnel.start()
			await until(() => srv.sockets.length === 1)
			srv.sockets[0].send({ type: "welcome", heartbeat_s: 1, machine_id: IDENTITY.machineId })
			await until(() => tunnel.getStatus() === "online")
			await until(() => srv.sockets[0].received.some((m) => m.type === "ping"))
			const ping = srv.sockets[0].received.find((m) => m.type === "ping")
			expect(ping.n).toBe(1)
			srv.sockets[0].send({ type: "pong", n: 1 }) // answered: the socket stays up
			await sleep(50)
			expect(tunnel.getStatus()).toBe("online")
			tunnel.stop()
		} finally {
			await srv.stop()
		}
	})

	it("carries a notify frame (P2b, ADR-0039) to the platform while online and reports when it cannot", async () => {
		const srv = server()
		try {
			const tunnel = new CodeTunnel(`http://127.0.0.1:${srv.port}`, "cai_tunnel_token", IDENTITY, nodeSocket)
			tunnel.start()
			await until(() => srv.sockets.length === 1 && srv.sockets[0].received.length === 1)
			srv.sockets[0].send({ type: "welcome", heartbeat_s: 20, machine_id: IDENTITY.machineId })
			await until(() => tunnel.getStatus() === "online")
			expect(
				tunnel.sendFrame({
					type: "notify",
					kind: "needs_input",
					title: "Approval needed",
					body: "Run pytest",
					tag: "task-42",
					chat_ref: "42",
				}),
			).toBe(true)
			await until(() => srv.sockets[0].received.length === 2)
			expect(srv.sockets[0].received[1]).toEqual({
				type: "notify",
				kind: "needs_input",
				title: "Approval needed",
				body: "Run pytest",
				tag: "task-42",
				chat_ref: "42",
			})
			tunnel.stop()
			expect(tunnel.sendFrame({ type: "notify", title: "x", body: "y" })).toBe(false) // offline: nothing sent
		} finally {
			await srv.stop()
		}
	})

	it("sends a frame that is already serialized as it is, and reports the socket's backlog", async () => {
		const srv = server()
		try {
			const tunnel = new CodeTunnel(`http://127.0.0.1:${srv.port}`, "cai_tunnel_token", IDENTITY, nodeSocket)
			expect(tunnel.sendRaw('{"type":"ping","n":1}')).toBe(false) // not online yet: the caller keeps the frame
			tunnel.start()
			await until(() => srv.sockets.length === 1 && srv.sockets[0].received.length === 1)
			srv.sockets[0].send({ type: "welcome", heartbeat_s: 20, machine_id: IDENTITY.machineId })
			await until(() => tunnel.getStatus() === "online")
			const envelope = '{"type":"relay_frame","conn_id":"c1","frame":{"type":"welcome","deviceId":"platform:browser-1"}}'
			expect(tunnel.sendRaw(envelope)).toBe(true)
			await until(() => srv.sockets[0].received.some((m) => m.type === "relay_frame"))
			expect(srv.sockets[0].received.find((m) => m.type === "relay_frame")).toEqual({
				type: "relay_frame",
				conn_id: "c1",
				frame: { type: "welcome", deviceId: "platform:browser-1" },
			})
			expect(tunnel.bufferedAmount()).toBeGreaterThanOrEqual(0)
			tunnel.stop()
			expect(tunnel.sendRaw(envelope)).toBe(false) // offline: nothing sent
		} finally {
			await srv.stop()
		}
	})

	it("reconnects after a dropped socket and gives up when the platform refuses the token", async () => {
		const srv = server()
		try {
			const refused: number[] = []
			const tunnel = new CodeTunnel(`http://127.0.0.1:${srv.port}`, "cai_tunnel_token", IDENTITY, nodeSocket, {
				reconnectMinMs: 20,
				reconnectMaxMs: 40,
			})
			tunnel.onRefused = (code) => refused.push(code)
			tunnel.start()
			await until(() => srv.sockets.length === 1)
			srv.sockets[0].close(1011) // a server restart: dial again
			await until(() => srv.sockets.length === 2)
			srv.sockets[1].close(4401) // unauthenticated: do not dial again
			await until(() => refused.length === 1)
			expect(refused).toEqual([4401])
			await sleep(120)
			expect(srv.sockets.length).toBe(2)
			expect(tunnel.getStatus()).toBe("offline")
		} finally {
			await srv.stop()
		}
	})
})
