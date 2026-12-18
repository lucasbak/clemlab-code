import { describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import https from "node:https"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import tls from "node:tls"
import type { SecretStorage } from "vscode"
import { WebSocket } from "ws"
import { RemoteAuditLog } from "../audit"
import { DeviceStore, PairingManager } from "../auth"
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

function httpsJson(port: number, method: string, pathname: string, body?: unknown): Promise<{ status: number; body: any }> {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : JSON.stringify(body)
		const req = https.request(
			{
				host: "127.0.0.1",
				port,
				path: pathname,
				method,
				rejectUnauthorized: false,
				headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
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
	const { dispatch, calls, cancelled } = createDispatcher()
	const port = await getFreePort()
	const bridge = new RemoteBridge({
		getController: () => ({}) as any,
		dispatch,
		devices,
		pairing,
		audit,
		serverVersion: "test",
		certWatchOptions,
	})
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
		devices,
		pairing,
		calls,
		cancelled,
		pairDevice,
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
