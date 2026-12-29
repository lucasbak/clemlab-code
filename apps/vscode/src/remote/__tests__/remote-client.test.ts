import { describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import type { SecretStorage } from "vscode"
import { WebSocket as NodeWebSocket } from "ws"
import { RemoteClient, type SocketLike, UnauthorizedError } from "../../../remote-ui/src/lib/remote-client"
import { RemoteAuditLog } from "../audit"
import { DeviceStore, PairingManager } from "../auth"
import { RemoteBridge, type RemoteGrpcDispatcher } from "../server"

/** Bun's `ws` needs the nested `tls` option to accept the self-signed test cert. */
class InsecureSocket implements SocketLike {
	private readonly inner: NodeWebSocket

	constructor(url: string) {
		this.inner = new NodeWebSocket(url, { rejectUnauthorized: false, tls: { rejectUnauthorized: false } } as any)
	}

	get readyState(): number {
		return this.inner.readyState
	}

	send(data: string): void {
		this.inner.send(data)
	}

	close(code?: number, reason?: string): void {
		this.inner.close(code, reason)
	}

	addEventListener(type: string, listener: (event: any) => void): void {
		;(this.inner as any).addEventListener(type, listener)
	}
}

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

async function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), "clemlab-client-"))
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
	const calls: string[] = []
	const cancelled: string[] = []
	const dispatch: RemoteGrpcDispatcher = {
		handleGrpcRequest: async (_controller, postMessage, request) => {
			calls.push(`${request.service}.${request.method}`)
			if (request.is_streaming) {
				await postMessage({
					type: "grpc_response",
					grpc_response: { message: { n: 1 }, request_id: request.request_id, is_streaming: true },
				})
				if ((request.message as { keepOpen?: boolean } | undefined)?.keepOpen) {
					return
				}
				await postMessage({
					type: "grpc_response",
					grpc_response: { message: { n: 2 }, request_id: request.request_id, is_streaming: false },
				})
				return
			}
			await postMessage({
				type: "grpc_response",
				grpc_response: { message: { ok: true }, request_id: request.request_id, is_streaming: false },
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
	const port = await getFreePort()
	const bridge = new RemoteBridge({
		// The focused conversation is shared, so conversation-scoped RPCs are allowed.
		getController: () =>
			({
				isRemoteControlEnabled: () => true,
				runRemoteOriginatedTask: (fn: () => Promise<any>) => fn(),
				runInView: (_viewId: string | undefined, fn: () => any) => fn(),
				ensureRemoteView: () => {},
			}) as any,
		dispatch,
		devices,
		pairing,
		audit,
		serverVersion: "test",
	})
	await bridge.start({ host: "127.0.0.1", port, certPath, keyPath })
	const pairToken = async (): Promise<string> => {
		const { code } = pairing.start()
		const res = await fetch(`https://127.0.0.1:${port}/pair`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code, deviceName: "studio-e2e" }),
			tls: { rejectUnauthorized: false },
		})
		const body: any = await res.json()
		return body.token
	}
	return {
		baseUrl: `https://127.0.0.1:${port}`,
		pairToken,
		calls,
		cancelled,
		cleanup: async () => {
			await bridge.stop()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

describe("remote-ui RemoteClient against the real bridge", () => {
	it("pairs, connects, and receives welcome metadata", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairToken()
			const client = new RemoteClient(ctx.baseUrl, token, InsecureSocket as any)
			const welcome = await client.connect()
			expect(welcome.protocolVersion).toBe(1)
			expect(welcome.deviceName).toBe("studio-e2e")
			expect(welcome.serverVersion).toBe("test")
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("rejects a bad token with UnauthorizedError", async () => {
		const ctx = await setup()
		try {
			const client = new RemoteClient(ctx.baseUrl, "not-a-real-token", InsecureSocket as any)
			await expect(client.connect()).rejects.toBeInstanceOf(UnauthorizedError)
		} finally {
			await ctx.cleanup()
		}
	})

	it("runs an allowed unary RPC and surfaces denied ones as errors", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairToken()
			const client = new RemoteClient(ctx.baseUrl, token, InsecureSocket as any)
			await client.connect()

			const result = await client.request("cline.TaskService", "cancelTask", {})
			expect(result).toEqual({ ok: true })
			expect(ctx.calls).toContain("cline.TaskService.cancelTask")

			await expect(client.request("cline.StateService", "updateSettings", {})).rejects.toThrow("not allowed")
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})

	it("streams frames and cancels the request on the bridge when unsubscribed", async () => {
		const ctx = await setup()
		try {
			const token = await ctx.pairToken()
			const client = new RemoteClient(ctx.baseUrl, token, InsecureSocket as any)
			await client.connect()

			const seen: number[] = []
			let completed = false
			client.stream(
				"cline.StateService",
				"subscribeToState",
				{},
				{
					onMessage: (message: any) => seen.push(message.n),
					onComplete: () => {
						completed = true
					},
				},
			)
			await new Promise((resolve) => setTimeout(resolve, 200))
			expect(seen).toEqual([1, 2])
			expect(completed).toBe(true)

			// A second stream that stays open until we cancel it explicitly.
			const cancelSecond = client.stream(
				"cline.StateService",
				"subscribeToState",
				{ keepOpen: true },
				{
					onMessage: () => {},
				},
			)
			await new Promise((resolve) => setTimeout(resolve, 100))
			cancelSecond()
			await new Promise((resolve) => setTimeout(resolve, 200))
			expect(ctx.cancelled.length).toBeGreaterThanOrEqual(1)
			client.close()
		} finally {
			await ctx.cleanup()
		}
	})
})
