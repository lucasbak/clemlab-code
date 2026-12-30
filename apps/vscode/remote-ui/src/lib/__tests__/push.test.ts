import { afterEach, describe, expect, test } from "bun:test"
import { loadPushKey, reportSubscription } from "../push"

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
