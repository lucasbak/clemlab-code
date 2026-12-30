import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { RemoteAuditLog } from "../../remote/audit"
import { RemoteBridge, type RemoteGrpcDispatcher } from "../../remote/server"
import { isRelayClientFrame, PlatformRelay, RelaySocket } from "../relay"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
	const started = Date.now()
	while (!condition()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error("timed out waiting for the condition")
		}
		await sleep(5)
	}
}

/** A relay wired to an in-memory tunnel: records every frame the extension would send. */
function relayHost(options: { enabled?: boolean; maxSessions?: number } = {}) {
	const sent: any[] = []
	const opened: { socket: RelaySocket; client: { clientId: string; clientName: string } }[] = []
	const relay = new PlatformRelay({
		send: (frame) => {
			sent.push(frame)
			return true
		},
		enabled: () => options.enabled ?? true,
		open: (socket, client) => {
			opened.push({ socket, client })
		},
		maxSessions: options.maxSessions,
	})
	return { relay, sent, opened }
}

describe("PlatformRelay", () => {
	it("refuses every client while the machine's relay setting is off", () => {
		const { relay, sent, opened } = relayHost({ enabled: false })
		relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "browser-1", client_name: "Chrome" })
		expect(opened).toEqual([])
		expect(sent).toEqual([{ type: "relay_refused", conn_id: "c1", reason: "relay_disabled" }])
		expect(relay.size).toBe(0)
	})

	it("opens a session, delivers the client's frames and carries the bridge's answers back", async () => {
		const { relay, sent, opened } = relayHost()
		relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "browser-1", client_name: "  Chrome on iPad " })
		expect(sent).toEqual([{ type: "relay_open_ok", conn_id: "c1" }])
		expect(opened).toHaveLength(1)
		expect(opened[0].client).toEqual({ clientId: "browser-1", clientName: "Chrome on iPad" })
		expect(relay.size).toBe(1)

		// The client's frame reaches the bridge as the bridge's message listener sees it.
		const delivered: any[] = []
		opened[0].socket.onMessage((raw) => delivered.push(JSON.parse(raw)))
		const request = {
			type: "grpc_request",
			grpc_request: {
				service: "cline.TaskService",
				method: "askResponse",
				message: {},
				request_id: "r1",
				is_streaming: false,
			},
		}
		relay.handleFrame({ type: "relay_frame", conn_id: "c1", frame: request })
		expect(delivered).toEqual([request])

		// What the bridge sends becomes a relay_frame on the tunnel.
		const sentOk = await new Promise<boolean>((resolve) => {
			opened[0].socket.send(JSON.stringify({ type: "welcome", deviceId: "platform:browser-1" }), (error) => resolve(!error))
		})
		expect(sentOk).toBe(true)
		expect(sent.at(-1)).toEqual({
			type: "relay_frame",
			conn_id: "c1",
			frame: { type: "welcome", deviceId: "platform:browser-1" },
		})

		// The client leaving closes the bridge's session and frees the slot.
		let closed = false
		opened[0].socket.onClose(() => {
			closed = true
		})
		relay.handleFrame({ type: "relay_close", conn_id: "c1", code: 1000 })
		expect(closed).toBe(true)
		expect(relay.size).toBe(0)
	})

	it("refuses a malformed client id and a client past the session cap", () => {
		const { relay, sent, opened } = relayHost({ maxSessions: 1 })
		relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "../etc/passwd", client_name: "x" })
		expect(sent.at(-1)).toEqual({ type: "relay_refused", conn_id: "c1", reason: "bad_client_id" })
		relay.handleFrame({ type: "relay_open", conn_id: "c2", client_id: "browser-1", client_name: "Chrome" })
		relay.handleFrame({ type: "relay_open", conn_id: "c3", client_id: "browser-2", client_name: "Safari" })
		expect(sent.at(-1)).toEqual({ type: "relay_refused", conn_id: "c3", reason: "too_many_sessions" })
		expect(opened).toHaveLength(1)
	})

	it("refuses when there is no bridge to serve the client, and drops every session when the tunnel goes", () => {
		const sent: any[] = []
		let fail = true
		const relay = new PlatformRelay({
			send: (frame) => {
				sent.push(frame)
				return true
			},
			enabled: () => true,
			open: () => {
				if (fail) {
					throw new Error("no bridge")
				}
			},
		})
		relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "browser-1", client_name: "Chrome" })
		expect(sent.at(-1)).toEqual({ type: "relay_refused", conn_id: "c1", reason: "bridge_unavailable" })
		expect(relay.size).toBe(0)

		fail = false
		relay.handleFrame({ type: "relay_open", conn_id: "c2", client_id: "browser-1", client_name: "Chrome" })
		expect(relay.size).toBe(1)
		relay.reset()
		expect(relay.size).toBe(0)
	})

	it("accepts only the remote protocol's client frames", () => {
		expect(isRelayClientFrame({ type: "grpc_request" })).toBe(true)
		expect(isRelayClientFrame({ type: "presence", visible: true })).toBe(true)
		expect(isRelayClientFrame({ type: "relay_open" })).toBe(false)
		expect(isRelayClientFrame(null)).toBe(false)
	})
})

describe("RemoteBridge over the relay", () => {
	it("serves a platform client as a device of its own: welcome, its own view, the allowlist and the switches", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "clemlab-relay-"))
		const calls: any[] = []
		const dispatch: RemoteGrpcDispatcher = {
			handleGrpcRequest: async (_controller, postMessage, request) => {
				calls.push(request)
				await postMessage({
					type: "grpc_response",
					grpc_response: { message: { ok: true }, request_id: request.request_id, is_streaming: request.is_streaming },
				})
			},
			handleGrpcRequestCancel: async () => {},
			cancelRequest: () => true,
		}
		let shared = true
		const controller = {
			isRemoteControlEnabled: () => shared,
			runRemoteOriginatedTask: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
			onSessionEvent: () => () => {},
			runInView: <T>(_viewId: string | undefined, fn: () => T): T => fn(),
			ensureRemoteView: () => {},
		}
		const bridge = new RemoteBridge({
			getController: () => controller as any,
			dispatch,
			devices: {} as any,
			pairing: {} as any,
			audit: new RemoteAuditLog(path.join(dir, "audit.jsonl")),
			serverVersion: "4.1.67",
		})
		const sent: any[] = []
		const relay = new PlatformRelay({
			send: (frame) => {
				sent.push(frame)
				return true
			},
			enabled: () => true,
			open: (socket, client) => bridge.openRelaySession(socket, client),
		})
		const request = (requestId: string, service: string, method: string, message: unknown = {}) =>
			relay.handleFrame({
				type: "relay_frame",
				conn_id: "c1",
				frame: {
					type: "grpc_request",
					grpc_request: { service, method, message, request_id: requestId, is_streaming: false },
				},
			})
		const answer = (requestId: string) =>
			sent.find((f) => f.type === "relay_frame" && f.frame.grpc_response?.request_id === requestId)?.frame.grpc_response
		try {
			relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "browser-1", client_name: "Chrome" })
			await until(() => sent.some((f) => f.type === "relay_frame"))
			const welcome = sent.find((f) => f.type === "relay_frame").frame
			expect(welcome.type).toBe("welcome")
			expect(welcome.deviceId).toBe("platform:browser-1")
			expect(welcome.deviceName).toBe("Chrome")
			expect(welcome.serverVersion).toBe("4.1.67")
			// push is the platform's, never the host's, for a relayed client
			expect(welcome.pushPublicKey).toBeUndefined()
			// no listener was started: the relay needs none
			expect(bridge.getStatus().running).toBe(false)
			expect(bridge.getStatus().connectedDevices).toBe(1)

			// An allowed request runs in the client's own view.
			request("r1", "cline.TaskService", "newTask", { text: "hello" })
			await until(() => calls.length === 1)
			expect(calls[0].view_id).toBe("remote:platform:browser-1")

			// An RPC outside the allowlist is refused as it is for a paired device.
			request("r2", "cline.StateService", "updateSettings")
			await until(() => answer("r2") !== undefined)
			expect(answer("r2").error).toContain("RPC not allowed from remote")

			// The conversation's remote-control switch still gates what a client may drive.
			shared = false
			request("r3", "cline.TaskService", "askResponse", { response_type: "yesButtonClicked" })
			await until(() => answer("r3") !== undefined)
			expect(answer("r3").error).toBe("Remote control is not enabled for this conversation")
			expect(calls).toHaveLength(1)
		} finally {
			relay.reset()
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
