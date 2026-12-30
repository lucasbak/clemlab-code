import { describe, expect, it } from "bun:test"
import {
	clearChosenMachine,
	loadChosenMachine,
	loadMachines,
	loadPlatformConfig,
	type PlatformConfig,
	platformClientId,
	platformClientName,
	relayUrl,
	saveChosenMachine,
} from "../platform"

const CONFIG: PlatformConfig = { mode: "platform", relay: "/code/relay", machines: "/code/app/api/machines" }

function reply(status: number, body: unknown): typeof fetch {
	return (async () =>
		({
			ok: status >= 200 && status < 300,
			status,
			json: async () => body,
		}) as unknown as Response) as unknown as typeof fetch
}

/** bun has no localStorage: the browser's store is stood up for the length of one test. */
function withStorage<T>(run: () => T): T {
	const memory = new Map<string, string>()
	;(globalThis as any).localStorage = {
		getItem: (key: string) => memory.get(key) ?? null,
		setItem: (key: string, value: string) => void memory.set(key, value),
		removeItem: (key: string) => void memory.delete(key),
	}
	try {
		return run()
	} finally {
		delete (globalThis as any).localStorage
	}
}

describe("platform mode (ADR-0037)", () => {
	it("reads config.json beside the bundle and ignores anything that is not a platform config", async () => {
		const config = await loadPlatformConfig(
			reply(200, { mode: "platform", relay: "/code/relay", machines: "/m", api: "/code/v1" }),
		)
		expect(config).toEqual({ mode: "platform", relay: "/code/relay", machines: "/m", api: "/code/v1" })
		expect(await loadPlatformConfig(reply(404, {}))).toBeNull() // the extension's own UI: no config.json
		expect(await loadPlatformConfig(reply(200, { mode: "local" }))).toBeNull()
		expect(await loadPlatformConfig(reply(200, { mode: "platform" }))).toBeNull()
		const broken = (async () => {
			throw new Error("offline")
		}) as unknown as typeof fetch
		expect(await loadPlatformConfig(broken)).toBeNull()
	})

	it("lists the account's machines, and says so when the platform session has ended", async () => {
		const machines = [{ machine_id: "m1", machine_label: "lucas-macbook", live: true, relay: true }]
		expect(await loadMachines(CONFIG, reply(200, { machines }))).toEqual(machines)
		expect(await loadMachines(CONFIG, reply(200, {}))).toEqual([])
		await expect(loadMachines(CONFIG, reply(401, { error: "no_session" }))).rejects.toThrow("session has ended")
		await expect(loadMachines(CONFIG, reply(503, {}))).rejects.toThrow("Could not list your machines (503)")
	})

	it("relays on the page's own origin, with the machine, the client id and the client name", () => {
		const url = new URL(relayUrl(CONFIG, "machine-1", "web-abc", "Chrome · macOS"))
		expect(url.protocol).toBe("wss:")
		expect(url.pathname).toBe("/code/relay")
		expect(url.searchParams.get("machine_id")).toBe("machine-1")
		expect(url.searchParams.get("client_id")).toBe("web-abc")
		expect(url.searchParams.get("client_name")).toBe("Chrome · macOS")
	})

	it("keeps one client id per browser and names the client for the machine's audit trail", () => {
		withStorage(() => {
			const first = platformClientId()
			expect(first).toMatch(/^web-[A-Za-z0-9-]{4,}$/)
			expect(platformClientId()).toBe(first) // stable while storage holds it
		})
		expect(platformClientName()).toMatch(/^[A-Za-z]+ · [A-Za-z]+$/)
	})

	it("names the macOS/iOS app as App, not Safari, in the machine's audit trail (P2c, ADR-0040)", () => {
		const appMac =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15 ClemlabCodeRemote/0.1.0"
		const appIOS =
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1 ClemlabCodeRemote/0.1.0"
		expect(platformClientName(appMac)).toBe("App · macOS")
		expect(platformClientName(appIOS)).toBe("App · iOS")
		// a browser is still named by its browser, and the same bundle in Safari without the token is Safari
		expect(platformClientName(appMac.replace(" ClemlabCodeRemote/0.1.0", ""))).toBe("Safari · macOS")
		expect(
			platformClientName(
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			),
		).toBe("Chrome · macOS")
		expect(platformClientName("")).toBe("Browser · Web")
	})

	it("remembers the chosen machine and forgets it on request", () => {
		withStorage(() => {
			clearChosenMachine()
			expect(loadChosenMachine()).toBeNull()
			saveChosenMachine("machine-1")
			expect(loadChosenMachine()).toBe("machine-1")
			clearChosenMachine()
			expect(loadChosenMachine()).toBeNull()
		})
	})
})
