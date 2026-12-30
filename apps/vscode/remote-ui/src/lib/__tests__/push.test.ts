import { afterEach, describe, expect, test } from "bun:test"
import { loadPushKey, readApnsDevice, registerApnsDevice, reportSubscription, unregisterApnsDevice } from "../push"

const originalFetch = globalThis.fetch

afterEach(() => {
	globalThis.fetch = originalFetch
})

describe("push in platform mode (ADR-0039)", () => {
	test("reads the platform's VAPID key from its push endpoint with the session cookie", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = []
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			calls.push({ url, init })
			return new Response(JSON.stringify({ key: "BOr-public-key" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		}) as unknown as typeof fetch

		expect(await loadPushKey("/code/app/api/")).toBe("BOr-public-key")
		expect(calls).toHaveLength(1)
		expect(calls[0].url).toBe("/code/app/api/push/key")
		expect(calls[0].init.credentials).toBe("include")
	})

	test("reports a subscription without a bearer token: the cookie is the credential", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = []
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			calls.push({ url, init })
			return new Response(JSON.stringify({ subscribed: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		}) as unknown as typeof fetch

		await reportSubscription("/code/app/api", "", { endpoint: "https://fcm.example/x", keys: { p256dh: "a", auth: "b" } })
		expect(calls[0].url).toBe("/code/app/api/push/subscribe")
		const headers = calls[0].init.headers as Record<string, string>
		expect(headers.Authorization).toBeUndefined()
		expect(calls[0].init.credentials).toBe("include")
	})

	test("a refused subscription surfaces the status", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "bad_request" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch
		await expect(
			reportSubscription("/code/app/api", "", { endpoint: "https://fcm.example/x", keys: { p256dh: "a", auth: "b" } }),
		).rejects.toThrow("400")
	})
})

describe("the app's APNs device (P2c, ADR-0041)", () => {
	const TOKEN = "ab".repeat(32)

	afterEach(() => {
		delete (globalThis as any).__clemlabApns
	})

	test("reads the token the shell injected, and ignores anything that is not one", () => {
		expect(readApnsDevice()).toBeNull()
		;(globalThis as any).__clemlabApns = { token: "not-hex" }
		expect(readApnsDevice()).toBeNull()
		;(globalThis as any).__clemlabApns = { token: "ab".repeat(31) }
		expect(readApnsDevice()).toBeNull()
		;(globalThis as any).__clemlabApns = { token: TOKEN, topic: "com.clemlab.code.remote", environment: "sandbox" }
		expect(readApnsDevice()).toEqual({ token: TOKEN, topic: "com.clemlab.code.remote", environment: "sandbox" })
		;(globalThis as any).__clemlabApns = { token: TOKEN, environment: "elsewhere" }
		expect(readApnsDevice()).toEqual({ token: TOKEN, topic: undefined, environment: undefined })
	})

	test("reports the device with the session cookie and no bearer token", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = []
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			calls.push({ url, init })
			return new Response(JSON.stringify({ registered: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		}) as unknown as typeof fetch

		expect(await registerApnsDevice("/code/app/api/", { token: TOKEN, environment: "production" })).toEqual({
			ok: true,
			status: 200,
			detail: "",
		})
		expect(calls[0].url).toBe("/code/app/api/push/apns")
		expect(calls[0].init.method).toBe("POST")
		expect(calls[0].init.credentials).toBe("include")
		expect((calls[0].init.headers as Record<string, string>).Authorization).toBeUndefined()
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ token: TOKEN, environment: "production" })
	})

	test("surfaces a refused device, and forgets one best-effort", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "apns_not_configured" }), {
				status: 503,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch
		const refused = await registerApnsDevice("/code/app/api", { token: TOKEN })
		expect(refused).toEqual({ ok: false, status: 503, detail: JSON.stringify({ error: "apns_not_configured" }) })
		globalThis.fetch = (async () => {
			throw new Error("offline")
		}) as unknown as typeof fetch
		expect(await registerApnsDevice("/code/app/api", { token: TOKEN })).toEqual({
			ok: false,
			status: 0,
			detail: "The platform could not be reached.",
		})

		const calls: Array<{ url: string; init: RequestInit }> = []
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			calls.push({ url, init })
			return new Response(JSON.stringify({ unregistered: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		}) as unknown as typeof fetch
		await unregisterApnsDevice("/code/app/api", TOKEN)
		expect(calls[0].url).toBe("/code/app/api/push/apns/unregister")
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ token: TOKEN })
	})
})
