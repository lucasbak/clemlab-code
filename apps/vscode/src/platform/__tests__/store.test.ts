import { describe, expect, it } from "bun:test"
import { type GlobalStateLike, PlatformStore, type SecretStorageLike, TOKEN_SECRET } from "../store"

/** An in-memory stand-in for the editor's secret storage and global state. */
function memoryStore() {
	const secrets = new Map<string, string>()
	const state = new Map<string, unknown>()
	const secretStorage: SecretStorageLike = {
		get: async (key) => secrets.get(key),
		store: async (key, value) => {
			secrets.set(key, value)
		},
		delete: async (key) => {
			secrets.delete(key)
		},
	}
	const globalState: GlobalStateLike = {
		get: <T>(key: string) => state.get(key) as T | undefined,
		update: async (key, value) => {
			state.set(key, value)
		},
	}
	return { store: new PlatformStore(secretStorage, globalState), secrets, state }
}

describe("PlatformStore", () => {
	it("keeps the token in secret storage, never in global state", async () => {
		const { store, secrets, state } = memoryStore()
		expect(await store.token()).toBeUndefined()
		await store.setToken("cai_platform_token")
		expect(await store.token()).toBe("cai_platform_token")
		expect(secrets.get(TOKEN_SECRET)).toBe("cai_platform_token")
		expect(state.size).toBe(0)
		await store.clearToken()
		expect(await store.token()).toBeUndefined()
	})

	it("generates the machine id once and returns the same id afterwards", () => {
		const { store, state } = memoryStore()
		const first = store.machineId()
		expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
		expect(store.machineId()).toBe(first)
		expect(state.size).toBe(1)
	})

	it("reuses a machine id written by an earlier session", () => {
		const { store, state } = memoryStore()
		state.set("clemlab.platform.machineId", "11111111-2222-3333-4444-555555555555")
		expect(store.machineId()).toBe("11111111-2222-3333-4444-555555555555")
	})
})
