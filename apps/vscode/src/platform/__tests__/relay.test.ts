import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { RemoteAuditLog } from "../../remote/audit"
import { RemoteBridge, type RemoteGrpcDispatcher } from "../../remote/server"
import { isRelayClientFrame, MAX_RELAY_UPLOAD_BYTES, PlatformRelay, RelaySocket } from "../relay"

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

	it("splices a bridge frame into the envelope as it was serialized, and reports the tunnel's backlog", () => {
		const sent: any[] = []
		const raw: string[] = []
		const opened: RelaySocket[] = []
		const relay = new PlatformRelay({
			send: (frame) => {
				sent.push(frame)
				return true
			},
			sendRaw: (json) => {
				raw.push(json)
				return true
			},
			bufferedAmount: () => 4_096,
			enabled: () => true,
			open: (socket) => opened.push(socket),
		})
		relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "browser-1", client_name: "Chrome" })
		const frame = {
			type: "grpc_response",
			grpc_response: {
				request_id: "r1",
				stateJson: JSON.stringify({ openTasks: [{ id: "t1" }], pad: "x".repeat(100_000) }),
			},
		}
		let ok: boolean | undefined
		opened[0].send(JSON.stringify(frame), (error) => {
			ok = !error
		})
		expect(ok).toBe(true)
		// the frame went out as one string, in the envelope the platform expects, with no second pass over it
		expect(raw).toHaveLength(1)
		expect(JSON.parse(raw[0])).toEqual({ type: "relay_frame", conn_id: "c1", frame })
		expect(sent.some((f) => f.type === "relay_frame")).toBe(false)
		// the backlog the bridge sheds a slow client on is the tunnel's own
		expect(opened[0].bufferedAmount()).toBe(4_096)
	})

	it("reports a frame that is not a JSON object as unserializable instead of putting it on the tunnel", () => {
		const raw: string[] = []
		const opened: RelaySocket[] = []
		const relay = new PlatformRelay({
			send: () => true,
			sendRaw: (json) => {
				raw.push(json)
				return true
			},
			enabled: () => true,
			open: (socket) => opened.push(socket),
		})
		relay.handleFrame({ type: "relay_open", conn_id: "c1", client_id: "browser-1", client_name: "Chrome" })
		let failure: Error | undefined
		opened[0].send("not json at all", (error) => {
			failure = error
		})
		expect(failure?.message).toBe("unserializable frame")
		expect(raw).toEqual([])
	})
})

describe("PlatformRelay attachments (P2b)", () => {
	/** A relay with an in-memory upload store: records what the host would write to disk. */
	function uploadHost(options: { store?: boolean } = {}) {
		const sent: any[] = []
		const stored: { name: string; mime?: string; body: Buffer }[] = []
		const relay = new PlatformRelay({
			send: (frame) => {
				sent.push(frame)
				return true
			},
			enabled: () => true,
			open: () => {},
			store:
				options.store === false
					? undefined
					: async (name, mime, body) => {
							stored.push({ name, mime, body })
							return { path: `/uploads/x-${name}`, name, size: body.length, kind: "file", mime }
						},
		})
		return { relay, sent, stored }
	}

	it("assembles the chunks, stores the file and answers with the path the host stored it at", async () => {
		const { relay, sent, stored } = uploadHost()
		const body = Buffer.from("an attachment from the platform — ünïcode", "utf8")
		const half = Math.floor(body.length / 2)
		relay.handleFrame({ type: "relay_upload_begin", req_id: "r1", name: "notes.txt", mime: "text/plain", size: body.length })
		relay.handleFrame({ type: "relay_upload_chunk", req_id: "r1", seq: 0, data: body.subarray(0, half).toString("base64") })
		relay.handleFrame({ type: "relay_upload_chunk", req_id: "r1", seq: 1, data: body.subarray(half).toString("base64") })
		relay.handleFrame({ type: "relay_upload_end", req_id: "r1" })
		await until(() => sent.some((f) => f.type === "relay_upload_ok"))
		expect(stored).toHaveLength(1)
		expect(stored[0].body.equals(body)).toBe(true)
		expect(stored[0].name).toBe("notes.txt")
		expect(sent.find((f) => f.type === "relay_upload_ok")).toEqual({
			type: "relay_upload_ok",
			req_id: "r1",
			upload: { path: "/uploads/x-notes.txt", name: "notes.txt", size: body.length, kind: "file", mime: "text/plain" },
		})
	})

	it("refuses an upload that is too large, cut short, empty, or when this machine cannot store one", async () => {
		const { relay, sent } = uploadHost()
		const error = (reqId: string) => sent.find((f) => f.type === "relay_upload_error" && f.req_id === reqId)?.message
		relay.handleFrame({ type: "relay_upload_begin", req_id: "big", name: "huge.bin", size: MAX_RELAY_UPLOAD_BYTES + 1 })
		expect(error("big")).toContain("too large")
		// no declared size: the cap is enforced on what actually arrives
		relay.handleFrame({ type: "relay_upload_begin", req_id: "sneaky", name: "huge.bin" })
		relay.handleFrame({
			type: "relay_upload_chunk",
			req_id: "sneaky",
			data: Buffer.alloc(MAX_RELAY_UPLOAD_BYTES + 1).toString("base64"),
		})
		expect(error("sneaky")).toContain("too large")
		relay.handleFrame({ type: "relay_upload_begin", req_id: "short", name: "a.txt", size: 10 })
		relay.handleFrame({ type: "relay_upload_chunk", req_id: "short", data: Buffer.from("abc").toString("base64") })
		relay.handleFrame({ type: "relay_upload_end", req_id: "short" })
		expect(error("short")).toContain("cut short")
		relay.handleFrame({ type: "relay_upload_begin", req_id: "empty", name: "a.txt", size: 0 })
		expect(error("empty")).toContain("too large")
		const noStore = uploadHost({ store: false })
		noStore.relay.handleFrame({ type: "relay_upload_begin", req_id: "nostore", name: "a.txt", size: 3 })
		expect(noStore.sent.find((f) => f.req_id === "nostore")?.message).toContain("cannot receive attachments")
	})

	it("reports a store that failed and drops a half-received upload when the tunnel goes", async () => {
		const sent: any[] = []
		const relay = new PlatformRelay({
			send: (frame) => {
				sent.push(frame)
				return true
			},
			enabled: () => true,
			open: () => {},
			store: async () => {
				throw new Error("disk is full")
			},
		})
		relay.handleFrame({ type: "relay_upload_begin", req_id: "r1", name: "a.txt", size: 3 })
		relay.handleFrame({ type: "relay_upload_chunk", req_id: "r1", data: Buffer.from("abc").toString("base64") })
		relay.handleFrame({ type: "relay_upload_end", req_id: "r1" })
		await until(() => sent.some((f) => f.type === "relay_upload_error"))
		expect(sent.find((f) => f.type === "relay_upload_error")?.message).toBe("disk is full")
		// a partial upload is forgotten with the tunnel: the end frame after a reconnect cannot resurrect it
		relay.handleFrame({ type: "relay_upload_begin", req_id: "r2", name: "b.txt", size: 3 })
		relay.handleFrame({ type: "relay_upload_chunk", req_id: "r2", data: Buffer.from("abc").toString("base64") })
		relay.reset()
		const before = sent.length
		relay.handleFrame({ type: "relay_upload_end", req_id: "r2" })
		expect(sent.length).toBe(before)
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
