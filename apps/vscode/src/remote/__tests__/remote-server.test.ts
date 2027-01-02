import { describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import https from "node:https"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import tls from "node:tls"
import { gunzipSync } from "node:zlib"
import type { SecretStorage } from "vscode"
import { WebSocket } from "ws"
import { RemoteAuditLog } from "../audit"
import { DeviceStore, PairingManager } from "../auth"
import { PushService } from "../push"
import { RemoteBridge, type RemoteGrpcDispatcher } from "../server"

function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer()
		srv.once("error", reject)
		srv.listen(0, "127.0.0.1", () => {
			const address = srv.address()
			const port = typeof address === "object" && address ? address.port : 0
			srv.close(() => resolve(port))
		})
	})
}

function makeSelfSignedCert(dir: string): { certPath: string; keyPath: string } {
	const keyPath = path.join(dir, "key.pem")
	const certPath = path.join(dir, "cert.pem")
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
		],
		{ stdio: "ignore" },
	)
	return { certPath, keyPath }
}

function httpsJson(
	port: number,
	method: string,
	pathname: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
	return new Promise((resolve, reject) => {
		const payload =
			body === undefined ? undefined : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)
		const req = https.request(
			{
				host: "127.0.0.1",
				port,
				path: pathname,
				method,
				rejectUnauthorized: false,
				headers: {
					...(body !== undefined && !headers["Content-Type"] && typeof body !== "string" && !Buffer.isBuffer(body)
						? { "Content-Type": "application/json" }
						: {}),
					...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
					...headers,
				},
			},
			(res) => {
				const chunks: Buffer[] = []
				res.on("data", (chunk: Buffer) => chunks.push(chunk))
				res.on("end", () => {
					try {
						resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) })
					} catch {
						resolve({ status: res.statusCode ?? 0, body: null })
					}
				})
			},
		)
		req.on("error", reject)
		if (payload) {
			req.write(payload)
		}
		req.end()
	})
}

/** SHA-256 fingerprint of the certificate the bridge currently presents. */
function peerFingerprint(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
			const fingerprint = socket.getPeerCertificate().fingerprint256
			socket.end()
			resolve(fingerprint)
		})
		socket.on("error", reject)
	})
}

class TestClient {
	private ws: WebSocket
	private queue: any[] = []
	private waiters: Array<(msg: any) => void> = []

	constructor(port: number) {
		// Bun's `ws` implementation needs the nested `tls` option to accept the self-signed test cert.
		this.ws = new WebSocket(`wss://127.0.0.1:${port}/rpc`, {
			rejectUnauthorized: false,
			tls: { rejectUnauthorized: false },
		} as any)
		this.ws.on("message", (data) => {
			const msg = JSON.parse(data.toString())
			const waiter = this.waiters.shift()
			if (waiter) {
				waiter(msg)
			} else {
				this.queue.push(msg)
			}
		})
		this.ws.on("error", () => {})
	}

	async open(): Promise<void> {
		if (this.ws.readyState === WebSocket.OPEN) {
			return
		}
		await new Promise<void>((resolve, reject) => {
			this.ws.once("open", () => resolve())
			this.ws.once("error", reject)
		})
	}

	next(timeoutMs = 3000): Promise<any> {
		if (this.queue.length > 0) {
			return Promise.resolve(this.queue.shift())
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs)
			this.waiters.push((msg) => {
				clearTimeout(timer)
				resolve(msg)
			})
		})
	}

	send(msg: unknown): void {
		this.ws.send(JSON.stringify(msg))
	}

	close(): void {
		this.ws.close()
	}
}

function createDispatcher() {
	const calls: any[] = []
	const cancelled: string[] = []
	const dispatch: RemoteGrpcDispatcher = {
		handleGrpcRequest: async (_controller, postMessage, request) => {
			calls.push(request)
			await postMessage({
				type: "grpc_response",
				grpc_response: {
					message: request.is_streaming ? { stateJson: "{}" } : { ok: true },
					request_id: request.request_id,
					is_streaming: request.is_streaming,
				},
			})
		},
		handleGrpcRequestCancel: async (_postMessage, cancel) => {
			cancelled.push(cancel.request_id)
		},
		cancelRequest: (requestId) => {
			cancelled.push(requestId)
			return true
		},
	}
	return { dispatch, calls, cancelled }
}

interface SetupOptions {
	certWatchOptions?: { intervalMs?: number; debounceMs?: number }
	uiDir?: string
	/** Enable Web Push (welcome carries a VAPID key; subscriptions accepted). */
	push?: boolean
}

/** The slice of the controller the bridge reads: the per-conversation switches. */
interface BridgeController {
	isRemoteControlEnabled: (taskId?: string) => boolean
	runRemoteOriginatedTask: <T>(fn: () => Promise<T>) => Promise<T>
	onSessionEvent: (listener: (messages: any[], event: { payload: { sessionId: string } }) => void) => () => void
	/** Runs `fn` with a view bound (the bridge passes the device's own view). */
	runInView: <T>(viewId: string | undefined, fn: () => T) => T
	/** Binds a device view to a conversation the first time the device is seen. */
	ensureRemoteView: (viewId: string | undefined) => void
	/** The task view's task: the conversation a paired device is looking at. */
	task?: { taskId: string }
}

async function setup(options: SetupOptions = {}) {
	const { certWatchOptions, uiDir } = options
	const dir = mkdtempSync(path.join(tmpdir(), "clemlab-remote-"))
	const { certPath, keyPath } = makeSelfSignedCert(dir)
	const raw = new Map<string, string>()
	const secrets = {
		get: async (key: string) => raw.get(key),
		store: async (key: string, value: string) => {
			raw.set(key, value)
		},
		delete: async (key: string) => {
			raw.delete(key)
		},
		onDidChange: () => ({ dispose: () => {} }),
	} as unknown as SecretStorage
	const devices = new DeviceStore(secrets)
	const pairing = new PairingManager(devices)
	const audit = new RemoteAuditLog(path.join(dir, "audit.jsonl"))
	const push = options.push ? new PushService({ devices, secrets }) : undefined
	const { dispatch, calls, cancelled } = createDispatcher()
	const port = await getFreePort()
	// Listeners the bridge registers for the partial-message stream.
	const sessionListeners = new Set<(messages: any[], event: { payload: { sessionId: string } }) => void>()
	// True unless a test simulates a conversation whose switch is off;
	// `runRemoteOriginatedTask` is a passthrough unless a test wraps it.
	const controller: BridgeController = {
		isRemoteControlEnabled: (_taskId?: string) => true,
		runRemoteOriginatedTask: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
		onSessionEvent: (listener) => {
			sessionListeners.add(listener)
			return () => {
				sessionListeners.delete(listener)
			}
		},
		// A single-conversation fake: the view binding has nothing to switch
		// between, so the callback just runs.
		runInView: <T>(_viewId: string | undefined, fn: () => T): T => fn(),
		ensureRemoteView: () => {},
	}
	const deps = {
		getController: () => controller as any,
		dispatch,
		devices,
		pairing,
		audit,
		push,
		serverVersion: "test",
		uploadsDir: path.join(dir, "uploads"),
		certWatchOptions,
	}
	const bridge = new RemoteBridge(deps)
	await bridge.start({ host: "127.0.0.1", port, certPath, keyPath, uiDir })
	const pairDevice = async (): Promise<string> => {
		const { code } = pairing.start()
		const res = await httpsJson(port, "POST", "/pair", { code, deviceName: "iPhone" })
		return res.body.token
	}
	return {
		bridge,
		port,
		certPath,
		keyPath,
		uiDir,
		uploadsDir: path.join(dir, "uploads"),
		devices,
		pairing,
		calls,
		cancelled,
		controller,
		pairDevice,
		/** Delivers one translated session event to every listener the bridge registered. */
		emitSessionEvent: (sessionId: string, messages: any[]) => {
			for (const listener of sessionListeners) {
				listener(messages, { payload: { sessionId } })
			}
		},
		/** A second bridge sharing the same deps, to exercise port contention. */
		createBridge: () => new RemoteBridge(deps),
		cleanup: async () => {
			await bridge.stop()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

describe("RemoteBridge", () => {
	it("refuses to start without TLS material", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "clemlab-remote-"))
		try {
			const bridge = new RemoteBridge({
				getController: () => ({}) as any,
				dispatch: createDispatcher().dispatch,
				devices: new DeviceStore({} as SecretStorage),
				pairing: new PairingManager(new DeviceStore({} as SecretStorage)),
				audit: new RemoteAuditLog(path.join(dir, "audit.jsonl")),
				serverVersion: "test",
			})
			await expect(bridge.start({ host: "127.0.0.1", port: 0, certPath: "", keyPath: "" })).rejects.toThrow(
				"TLS is required",
			)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("serves /health and rejects pairing when no code is active", async () => {
		const ctx = await setup()
		try {
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
			expect(health.body.ok).toBe(true)
			expect(health.body.name).toBe("clemlab-code-remote")

			const denied = await httpsJson(ctx.port, "POST", "/pair", { code: "123456", deviceName: "iPhone" })
			expect(denied.status).toBe(403)
			expect(denied.body.error).toBe("pairing_not_active")
		} finally {
			await ctx.cleanup()
		}
	})

	it("pairs a device, rejects bad tokens and welcomes good ones", async () => {
		const ctx = await setup()
		try {
			const { code } = ctx.pairing.start()
			const wrongCode = code === "000000" ? "111111" : "000000"
			const wrongPair = await httpsJson(ctx.port, "POST", "/pair", { code: wrongCode })
			expect(wrongPair.status).toBe(403)
			expect(wrongPair.body.error).toBe("invalid_code")

			const paired = await httpsJson(ctx.port, "POST", "/pair", { code, deviceName: "iPhone" })
			expect(paired.status).toBe(200)
			expect(typeof paired.body.token).toBe("string")

			const bad = new TestClient(ctx.port)
			await bad.open()
			bad.send({ type: "hello", token: "not-a-real-token" })
			const err = await bad.next()
			expect(err.type).toBe("error")
			expect(err.code).toBe("unauthorized")
			bad.close()

			const good = new TestClient(ctx.port)
			await good.open()
			good.send({ type: "hello", token: paired.body.token })
			const welcome = await good.next()
			expect(welcome.type).toBe("welcome")
			expect(welcome.protocolVersion).toBe(1)
			expect(welcome.deviceName).toBe("iPhone")
			good.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("registers and removes Web Push subscriptions for paired devices only", async () => {
		const ctx = await setup({ push: true })
		try {
			const subscription = {
				endpoint: "https://push.example/abc",
				keys: { p256dh: "p256dh-key", auth: "auth-key" },
			}
			const anonymous = await httpsJson(ctx.port, "POST", "/push/subscribe", subscription)
			expect(anonymous.status).toBe(401)

			const token = await ctx.pairDevice()
			const auth = { Authorization: `Bearer ${token}` }

			// Only https endpoints are accepted: the host POSTs to this URL.
			const insecure = await httpsJson(
				ctx.port,
				"POST",
				"/push/subscribe",
				{ ...subscription, endpoint: "http://push.example/abc" },
				auth,
			)
			expect(insecure.status).toBe(400)

			const ok = await httpsJson(ctx.port, "POST", "/push/subscribe", subscription, auth)
			expect(ok.status).toBe(200)
			expect((await ctx.devices.pushTargets()).length).toBe(1)

			// Re-posting the same endpoint replaces it instead of duplicating.
			await httpsJson(ctx.port, "POST", "/push/subscribe", subscription, auth)
			expect((await ctx.devices.pushTargets()).length).toBe(1)

			const removed = await httpsJson(ctx.port, "POST", "/push/unsubscribe", { endpoint: subscription.endpoint }, auth)
			expect(removed.status).toBe(200)
			expect((await ctx.devices.pushTargets()).length).toBe(0)
		} finally {
			await ctx.cleanup()
		}
	})

	it("advertises the VAPID key in welcome and tracks client presence", async () => {
		const ctx = await setup({ push: true })
		try {
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			const welcome = await client.next()
			expect(welcome.type).toBe("welcome")
			expect(typeof welcome.pushPublicKey).toBe("string")
			expect(welcome.pushPublicKey.length).toBeGreaterThan(20)
			expect(ctx.bridge.isClientVisible()).toBe(false)

			client.send({ type: "presence", visible: true })
			await new Promise((resolve) => setTimeout(resolve, 50))
			expect(ctx.bridge.isClientVisible()).toBe(true)

			client.send({ type: "presence", visible: false })
			await new Promise((resolve) => setTimeout(resolve, 50))
			expect(ctx.bridge.isClientVisible()).toBe(false)
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("omits the VAPID key when push is not configured", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			const welcome = await client.next()
			expect(welcome.type).toBe("welcome")
			expect(welcome.pushPublicKey).toBeUndefined()
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("stores uploaded files on the host for paired devices only", async () => {
		const ctx = await setup()
		try {
			const anonymous = await httpsJson(ctx.port, "POST", "/upload", "hello", {
				"Content-Type": "text/plain",
				"X-File-Name": encodeURIComponent("notes.txt"),
			})
			expect(anonymous.status).toBe(401)
			expect(existsSync(ctx.uploadsDir)).toBe(false)

			const token = await ctx.pairDevice()
			const auth = { Authorization: `Bearer ${token}` }

			const text = await httpsJson(ctx.port, "POST", "/upload", "hello world", {
				...auth,
				"Content-Type": "text/plain",
				"X-File-Name": encodeURIComponent("notes.txt"),
			})
			expect(text.status).toBe(200)
			expect(text.body.kind).toBe("file")
			expect(text.body.name).toBe("notes.txt")
			expect(text.body.size).toBe(11)
			expect(text.body.dataUrl).toBeUndefined()
			// The path the UI hands to the SDK must exist on the host and hold the bytes.
			expect(path.dirname(text.body.path)).toBe(ctx.uploadsDir)
			expect(readFileSync(text.body.path, "utf8")).toBe("hello world")

			// A traversal attempt is neutralized: the file still lands inside uploadsDir.
			const sneaky = await httpsJson(ctx.port, "POST", "/upload", "x", {
				...auth,
				"Content-Type": "text/plain",
				"X-File-Name": encodeURIComponent("../../etc/passwd"),
			})
			expect(sneaky.status).toBe(200)
			expect(sneaky.body.name).toBe("passwd")
			expect(path.dirname(sneaky.body.path)).toBe(ctx.uploadsDir)

			// Images come back with an inline data URL the UI can preview and send.
			const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
			const image = await httpsJson(ctx.port, "POST", "/upload", png, {
				...auth,
				"Content-Type": "image/png",
				"X-File-Name": encodeURIComponent("shot.png"),
			})
			expect(image.status).toBe(200)
			expect(image.body.kind).toBe("image")
			expect(image.body.dataUrl).toBe(`data:image/png;base64,${png.toString("base64")}`)
		} finally {
			await ctx.cleanup()
		}
	})

	it("denies RPCs outside the allowlist and forwards allowed ones", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.StateService",
					method: "updateSettings",
					message: {},
					request_id: "r1",
					is_streaming: false,
				},
			})
			const denied = await client.next()
			expect(denied.type).toBe("grpc_response")
			expect(denied.grpc_response.error).toContain("not allowed")
			expect(ctx.calls.length).toBe(0)

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "cancelTask",
					message: {},
					request_id: "r2",
					is_streaming: false,
				},
			})
			const ok = await client.next()
			expect(ok.grpc_response.request_id).toBe("r2")
			expect(ok.grpc_response.message).toEqual({ ok: true })
			expect(ctx.calls.length).toBe(1)
			expect(ctx.calls[0].method).toBe("cancelTask")
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("refuses RPCs aimed at a conversation whose remote-control switch is off", async () => {
		const ctx = await setup()
		try {
			ctx.controller.isRemoteControlEnabled = () => false
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "cancelTask",
					message: {},
					request_id: "r1",
					is_streaming: false,
				},
			})
			const denied = await client.next()
			expect(denied.grpc_response.error).toContain("not enabled for this conversation")
			expect(ctx.calls.length).toBe(0)

			// A tab-addressed RPC is checked against that tab's own switch.
			const asked: (string | undefined)[] = []
			ctx.controller.isRemoteControlEnabled = (taskId?: string) => {
				asked.push(taskId)
				return taskId === "tab-shared"
			}
			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "focusTask",
					message: { value: "tab-private" },
					request_id: "r2",
					is_streaming: false,
				},
			})
			const deniedTab = await client.next()
			expect(deniedTab.grpc_response.error).toContain("not enabled for this conversation")

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "focusTask",
					message: { value: "tab-shared" },
					request_id: "r3",
					is_streaming: false,
				},
			})
			const okTab = await client.next()
			expect(okTab.grpc_response.message).toEqual({ ok: true })
			expect(asked).toEqual(["tab-private", "tab-shared"])
			expect(ctx.calls.map((call) => call.method)).toEqual(["focusTask"])
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("runs each device's RPCs in that device's own view", async () => {
		const ctx = await setup()
		try {
			// The device's conversation is whichever one its view shows, so the
			// scope check and the handler both have to run with that view bound.
			const viewsSeen: (string | undefined)[] = []
			ctx.controller.runInView = <T>(viewId: string | undefined, fn: () => T): T => {
				viewsSeen.push(viewId)
				return fn()
			}
			const ensured: (string | undefined)[] = []
			ctx.controller.ensureRemoteView = (viewId: string | undefined) => {
				ensured.push(viewId)
			}
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			const welcome = await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "cancelTask",
					message: {},
					request_id: "r1",
					is_streaming: false,
				},
			})
			const ok = await client.next()
			expect(ok.grpc_response.message).toEqual({ ok: true })

			// The device is one stable view, named after the device, and the
			// handler received the request with that view stamped on it.
			const expected = `remote:${welcome.deviceId}`
			expect(ensured).toEqual([expected])
			expect(viewsSeen).toEqual([expected])
			expect(ctx.calls[0].view_id).toBe(expected)
			// A device never chooses its own view: whatever it sends is overridden.
			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "cancelTask",
					message: {},
					request_id: "r2",
					is_streaming: false,
					view_id: "the-host-sidebar",
				},
			})
			await client.next()
			expect(ctx.calls[1].view_id).toBe(expected)
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("runs a remote newTask inside runRemoteOriginatedTask so the task it starts is shared", async () => {
		const ctx = await setup()
		try {
			const wrapped: string[] = []
			ctx.controller.runRemoteOriginatedTask = async <T>(fn: () => Promise<T>): Promise<T> => {
				wrapped.push("enter")
				return fn()
			}
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.TaskService",
					method: "newTask",
					message: { text: "fix the tests" },
					request_id: "r1",
					is_streaming: false,
				},
			})
			const ok = await client.next()
			expect(ok.grpc_response.message).toEqual({ ok: true })
			expect(wrapped).toEqual(["enter"])
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("streams partial messages only for conversations that are shared", async () => {
		const ctx = await setup()
		try {
			ctx.controller.isRemoteControlEnabled = (taskId?: string) => taskId === "tab-shared"
			ctx.controller.task = { taskId: "tab-shared" }
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.UiService",
					method: "subscribeToPartialMessage",
					message: {},
					request_id: "p1",
					is_streaming: true,
				},
			})
			// The bridge serves the stream itself: the host-wide broadcast would
			// hand the device every session's in-flight text.
			await new Promise((resolve) => setTimeout(resolve, 100))
			expect(ctx.calls.length).toBe(0)

			ctx.emitSessionEvent("tab-private", [{ ts: 1, type: "say", say: "text", text: "private words", partial: true }])
			ctx.emitSessionEvent("tab-shared", [{ ts: 2, type: "say", say: "text", text: "shared words", partial: true }])

			const frame = await client.next()
			expect(frame.grpc_response.request_id).toBe("p1")
			expect(frame.grpc_response.is_streaming).toBe(true)
			expect(frame.grpc_response.message.text).toBe("shared words")
			// Nothing from the unshared conversation reached the device.
			await expect(client.next(300)).rejects.toThrow()
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("does not stream a background shared conversation's partials into the focused transcript", async () => {
		const ctx = await setup()
		try {
			// Both tabs are shared, but the device is looking at one of them: the
			// client merges partials into the transcript it shows, so the other
			// tab's in-flight rows would land in the wrong conversation.
			ctx.controller.isRemoteControlEnabled = (taskId?: string) => taskId === "tab-focused" || taskId === "tab-bg"
			ctx.controller.task = { taskId: "tab-focused" }
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.UiService",
					method: "subscribeToPartialMessage",
					message: {},
					request_id: "p2",
					is_streaming: true,
				},
			})
			await new Promise((resolve) => setTimeout(resolve, 100))

			ctx.emitSessionEvent("tab-bg", [{ ts: 1, type: "say", say: "text", text: "background thinking", partial: true }])
			ctx.emitSessionEvent("tab-focused", [{ ts: 2, type: "say", say: "text", text: "focused thinking", partial: true }])

			const frame = await client.next()
			expect(frame.grpc_response.message.text).toBe("focused thinking")
			await expect(client.next(300)).rejects.toThrow()
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("cancels a socket's streaming requests when it disconnects", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			client.send({
				type: "grpc_request",
				grpc_request: {
					service: "cline.StateService",
					method: "subscribeToState",
					message: {},
					request_id: "s1",
					is_streaming: true,
				},
			})
			const first = await client.next()
			expect(first.grpc_response.is_streaming).toBe(true)

			client.close()
			await new Promise((resolve) => setTimeout(resolve, 300))
			expect(ctx.cancelled).toContain("s1")
		} finally {
			await ctx.cleanup()
		}
	})

	it("serves the built remote UI when uiDir is configured", async () => {
		const uiDir = mkdtempSync(path.join(tmpdir(), "clemlab-ui-"))
		writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>Clemlab Code Remote</title>")
		const ctx = await setup({ uiDir })
		try {
			const page = await new Promise<{ status: number; contentType: string; body: string }>((resolve, reject) => {
				https
					.get({ host: "127.0.0.1", port: ctx.port, path: "/", rejectUnauthorized: false }, (res) => {
						const chunks: Buffer[] = []
						res.on("data", (chunk: Buffer) => chunks.push(chunk))
						res.on("end", () =>
							resolve({
								status: res.statusCode ?? 0,
								contentType: String(res.headers["content-type"] ?? ""),
								body: Buffer.concat(chunks).toString("utf8"),
							}),
						)
					})
					.on("error", reject)
			})
			expect(page.status).toBe(200)
			expect(page.contentType).toContain("text/html")
			expect(page.body).toContain("Clemlab Code Remote")
		} finally {
			await ctx.cleanup()
			rmSync(uiDir, { recursive: true, force: true })
		}
	})

	it("deflates a large asset for a browser and answers 304 to a revalidation", async () => {
		const uiDir = mkdtempSync(path.join(tmpdir(), "clemlab-ui-"))
		mkdirSync(path.join(uiDir, "assets"))
		const bundle = `console.log(${'"a"'.repeat(4_000)})`
		writeFileSync(path.join(uiDir, "assets", "index-abc123.js"), bundle)
		const ctx = await setup({ uiDir })
		const get = (headers: Record<string, string>) =>
			new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
				(resolve, reject) => {
					https
						.get(
							{
								host: "127.0.0.1",
								port: ctx.port,
								path: "/assets/index-abc123.js",
								headers,
								rejectUnauthorized: false,
							},
							(res) => {
								const chunks: Buffer[] = []
								res.on("data", (chunk: Buffer) => chunks.push(chunk))
								res.on("end", () =>
									resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
								)
							},
						)
						.on("error", reject)
				},
			)
		try {
			const first = await get({ "Accept-Encoding": "gzip, deflate, br" })
			expect(first.status).toBe(200)
			expect(first.headers["content-encoding"]).toBe("gzip")
			expect(String(first.headers["vary"])).toContain("Accept-Encoding")
			expect(String(first.headers["cache-control"])).toContain("immutable")
			expect(first.body.length).toBeLessThan(Buffer.byteLength(bundle))
			expect(gunzipSync(first.body).toString("utf8")).toBe(bundle)

			const etag = String(first.headers.etag ?? "")
			expect(etag).not.toBe("")
			const again = await get({ "Accept-Encoding": "gzip", "If-None-Match": etag })
			expect(again.status).toBe(304)
			expect(again.body.length).toBe(0)
		} finally {
			await ctx.cleanup()
			rmSync(uiDir, { recursive: true, force: true })
		}
	})

	it("releases the port immediately on stop even while a client is still connected", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairDevice()
			const client = new TestClient(ctx.port)
			await client.open()
			client.send({ type: "hello", token })
			await client.next()

			// Regression: `stop()` used to await `wss.close()` (which waits for the
			// client's close handshake, 30 s in `ws`) before closing the listener, so a
			// window reload kept the port bound for half a minute.
			const startedAt = Date.now()
			await ctx.bridge.stop()
			expect(Date.now() - startedAt).toBeLessThan(2000)
			expect(ctx.bridge.getStatus().running).toBe(false)

			// The port is free again: a fresh bridge binds it right away.
			const restarted = ctx.createBridge()
			await restarted.start({ host: "127.0.0.1", port: ctx.port, certPath: ctx.certPath, keyPath: ctx.keyPath })
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
			await restarted.stop()
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("retries while the port is still bound and arms once the previous host releases it", async () => {
		const ctx = await setup()
		try {
			const second = ctx.createBridge()
			const attempts: number[] = []
			const startPromise = second.start(
				{ host: "127.0.0.1", port: ctx.port, certPath: ctx.certPath, keyPath: ctx.keyPath },
				{
					portRetryMs: 5000,
					portRetryIntervalMs: 50,
					onWaitingForPort: ({ attempt }) => attempts.push(attempt),
				},
			)
			// Let a few retries fail while the first bridge still holds the port.
			await new Promise((resolve) => setTimeout(resolve, 200))
			await ctx.bridge.stop()
			await startPromise

			expect(attempts.length).toBeGreaterThan(0)
			expect(second.getStatus().running).toBe(true)
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
			await second.stop()
		} finally {
			await ctx.cleanup()
		}
	})

	it("fails with a clear message when the port stays bound, and can still arm once it is free", async () => {
		const ctx = await setup()
		try {
			const second = ctx.createBridge()
			const config = { host: "127.0.0.1", port: ctx.port, certPath: ctx.certPath, keyPath: ctx.keyPath }
			await expect(second.start(config, { portRetryMs: 150, portRetryIntervalMs: 50 })).rejects.toThrow("still in use")
			expect(second.getStatus().running).toBe(false)

			await ctx.bridge.stop()
			await second.start(config)
			expect(second.getStatus().running).toBe(true)
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
			await second.stop()
		} finally {
			await ctx.cleanup()
		}
	})

	it("treats re-arming with the same settings as a no-op", async () => {
		const ctx = await setup()
		try {
			// Same config the bridge was started with: keeps the listener and clients.
			await ctx.bridge.start({
				host: "127.0.0.1",
				port: ctx.port,
				certPath: ctx.certPath,
				keyPath: ctx.keyPath,
				uiDir: ctx.uiDir,
			})
			expect(ctx.bridge.getStatus().running).toBe(true)
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
		} finally {
			await ctx.cleanup()
		}
	})

	it("serializes concurrent arm attempts", async () => {
		const ctx = await setup()
		try {
			const second = ctx.createBridge()
			const config = { host: "127.0.0.1", port: ctx.port, certPath: ctx.certPath, keyPath: ctx.keyPath }
			await ctx.bridge.stop()
			await Promise.all([second.start(config), second.start(config)])
			expect(second.getStatus().running).toBe(true)
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
			await second.stop()
		} finally {
			await ctx.cleanup()
		}
	})

	// In-place TLS reload relies on `https.Server.setSecureContext`, which Node (the
	// VS Code extension host) provides but Bun's `node:https` does not implement.
	const supportsHotReloadTls = typeof (https.Server.prototype as { setSecureContext?: unknown }).setSecureContext === "function"

	it.skipIf(!supportsHotReloadTls)("hot-reloads a renewed certificate without dropping the listener", async () => {
		const ctx = await setup({ certWatchOptions: { intervalMs: 50, debounceMs: 50 } })
		const renewalDir = mkdtempSync(path.join(tmpdir(), "clemlab-remote-renew-"))
		try {
			const before = await peerFingerprint(ctx.port)
			const renewed = makeSelfSignedCert(renewalDir)
			cpSync(renewed.certPath, ctx.certPath, { force: true })
			cpSync(renewed.keyPath, ctx.keyPath, { force: true })

			// wait past the poll + debounce window
			await new Promise((resolve) => setTimeout(resolve, 700))

			const after = await peerFingerprint(ctx.port)
			expect(after).not.toBe(before)
			const health = await httpsJson(ctx.port, "GET", "/health")
			expect(health.status).toBe(200)
		} finally {
			rmSync(renewalDir, { recursive: true, force: true })
			await ctx.cleanup()
		}
	})
})
