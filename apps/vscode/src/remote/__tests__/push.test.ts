import { describe, expect, it } from "bun:test"
import type { SecretStorage } from "vscode"
import { DeviceStore } from "../auth"
import { loadOrCreateVapidKeys, type PushSender, type PushSendResult, PushService } from "../push"

function memorySecrets(): { secrets: SecretStorage; raw: Map<string, string> } {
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
	return { secrets, raw }
}

const SUBSCRIPTION = {
	endpoint: "https://push.example/abc",
	keys: { p256dh: "p256dh-key", auth: "auth-key" },
}

describe("loadOrCreateVapidKeys", () => {
	it("generates a keypair once and reuses it", async () => {
		const { secrets } = memorySecrets()
		const first = await loadOrCreateVapidKeys(secrets)
		expect(first.publicKey.length).toBeGreaterThan(20)
		expect(first.privateKey.length).toBeGreaterThan(20)
		expect(await loadOrCreateVapidKeys(secrets)).toEqual(first)
	})

	it("replaces a corrupt stored keypair", async () => {
		const { secrets, raw } = memorySecrets()
		raw.set("clemlab.remote.vapid", "not json")
		const keys = await loadOrCreateVapidKeys(secrets)
		expect(typeof keys.publicKey).toBe("string")
		expect(raw.get("clemlab.remote.vapid") ?? "").toContain(keys.publicKey)
	})
})

describe("PushService", () => {
	it("fans out to every subscription and prunes ones the push service reports gone", async () => {
		const { secrets } = memorySecrets()
		const devices = new DeviceStore(secrets)
		const { device } = await devices.add("iPhone")
		await devices.addPushSubscription(device.id, SUBSCRIPTION)
		await devices.addPushSubscription(device.id, { endpoint: "https://push.example/gone", keys: SUBSCRIPTION.keys })
		const sent: string[] = []
		const sender: PushSender = {
			async send(subscription): Promise<PushSendResult> {
				sent.push(subscription.endpoint)
				return subscription.endpoint.endsWith("/gone") ? "gone" : "sent"
			},
		}
		const service = new PushService({ devices, secrets, sender })
		const delivered = await service.sendToAll({ title: "Task finished", body: "Done", tag: "task-1" })
		expect(delivered).toBe(1)
		expect(sent.sort()).toEqual(["https://push.example/abc", "https://push.example/gone"])
		const remaining = await devices.pushTargets()
		expect(remaining.map((target) => target.subscription.endpoint)).toEqual(["https://push.example/abc"])
	})

	it("sends nothing when no device subscribed", async () => {
		const { secrets } = memorySecrets()
		const devices = new DeviceStore(secrets)
		const service = new PushService({ devices, secrets, sender: { send: async () => "sent" as const } })
		expect(await service.sendToAll({ title: "x", body: "y" })).toBe(0)
	})

	it("exposes the same VAPID public key across service instances", async () => {
		const { secrets } = memorySecrets()
		const devices = new DeviceStore(secrets)
		const first = new PushService({ devices, secrets })
		const second = new PushService({ devices, secrets })
		expect(await first.publicKey()).toBe(await second.publicKey())
	})

	it("keeps device listings free of push subscriptions", async () => {
		const { secrets } = memorySecrets()
		const devices = new DeviceStore(secrets)
		const { device } = await devices.add("iPhone")
		await devices.addPushSubscription(device.id, SUBSCRIPTION)
		const listed = await devices.list()
		expect(listed.length).toBe(1)
		expect("pushSubscriptions" in listed[0]).toBe(false)
	})
})
