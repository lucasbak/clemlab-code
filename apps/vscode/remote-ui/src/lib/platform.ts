/**
 * Platform mode (ADR-0037): the same bundle served by the Clemlab platform
 * (the dashboard's `/code/app/`) instead of the extension's own listener.
 *
 * There is no device token here: the browser's platform session is the
 * credential, the dashboard adds it to the relay's handshake, and the frames
 * travel down the machine's own tunnel. `config.json` beside the bundle says
 * where the relay and the machine list are; its absence (or any other mode)
 * means this is the extension's own UI and the pairing flow applies.
 */

export interface PlatformConfig {
	mode: "platform"
	/** Path of the websocket that carries this client's session to the machine. */
	relay: string
	/** Path of the list of the account's machines (live, and whether each allows the relay). */
	machines: string
	/** Path of the platform's push endpoints (P2b, ADR-0039): the VAPID key and the subscriptions. */
	push?: string
	/** Path of the platform API (the dashboard's hop of it; used from P2b: uploads and push). */
	api?: string
}

export interface PlatformMachine {
	machine_id: string
	machine_label?: string
	platform?: string
	version?: string
	last_seen_at?: string
	live: boolean
	relay: boolean
}

const CLIENT_KEY = "clemlab.remote.client"
const MACHINE_KEY = "clemlab.remote.machine"
const CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function storage(): Storage | null {
	try {
		return (globalThis as any).localStorage ?? null
	} catch {
		return null
	}
}

/** Reads `config.json` beside the bundle. `null` means this is not a platform client (the extension's own UI). */
export async function loadPlatformConfig(fetchImpl: typeof fetch = fetch): Promise<PlatformConfig | null> {
	try {
		const response = await fetchImpl("./config.json", { cache: "no-store" })
		if (!response.ok) {
			return null
		}
		const body = await response.json()
		if (body?.mode !== "platform" || typeof body.relay !== "string" || typeof body.machines !== "string") {
			return null
		}
		return {
			mode: "platform",
			relay: body.relay,
			machines: body.machines,
			push: typeof body.push === "string" ? body.push : undefined,
			api: typeof body.api === "string" ? body.api : undefined,
		}
	} catch {
		return null
	}
}

/** The account's machines: which are live now, and which allow the platform to drive them. */
export async function loadMachines(config: PlatformConfig, fetchImpl: typeof fetch = fetch): Promise<PlatformMachine[]> {
	const response = await fetchImpl(config.machines, { cache: "no-store", credentials: "same-origin" })
	if (response.status === 401) {
		throw new Error("Your platform session has ended. Sign in to the platform again.")
	}
	if (!response.ok) {
		throw new Error(`Could not list your machines (${response.status}).`)
	}
	const body = await response.json()
	return Array.isArray(body?.machines) ? body.machines : []
}

/** A stable id for this browser: the machine gives each platform client its own view (`remote:platform:<id>`). */
export function platformClientId(): string {
	const held = storage()?.getItem(CLIENT_KEY)
	if (held && CLIENT_ID.test(held)) {
		return held
	}
	const random = (globalThis as any).crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 12)
	const fresh = `web-${random}`.slice(0, 64)
	storage()?.setItem(CLIENT_KEY, fresh)
	return fresh
}

/** What the machine calls this client in its audit trail: the browser, or the app, on the platform it runs on. */
export function platformClientName(ua: string = globalThis.navigator?.userAgent ?? ""): string {
	// The macOS/iOS app (P2c, ADR-0040) is the same bundle in a WKWebView with its own user-agent token; the
	// machine's audit trail then says App rather than Safari.
	const app = /ClemlabCodeRemote\//.test(ua)
	const browser = app
		? "App"
		: /Edg\//.test(ua)
			? "Edge"
			: /Chrome\//.test(ua)
				? "Chrome"
				: /Safari\//.test(ua)
					? "Safari"
					: /Firefox\//.test(ua)
						? "Firefox"
						: "Browser"
	const os = /iPhone|iPad/.test(ua)
		? "iOS"
		: /Android/.test(ua)
			? "Android"
			: /Macintosh/.test(ua)
				? "macOS"
				: /Windows/.test(ua)
					? "Windows"
					: "Web"
	return `${browser} · ${os}`
}

/** The relay's websocket URL for one machine: same origin as the page, whose cookie is the credential. */
export function relayUrl(config: PlatformConfig, machineId: string, clientId: string, clientName: string): string {
	const url = new URL(config.relay, globalThis.location?.href ?? "https://localhost/")
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
	url.search = new URLSearchParams({
		machine_id: machineId,
		client_id: clientId,
		client_name: clientName,
	}).toString()
	return url.toString()
}

export function loadChosenMachine(): string | null {
	const held = storage()?.getItem(MACHINE_KEY)
	return held && held.length > 0 ? held : null
}

export function saveChosenMachine(machineId: string): void {
	storage()?.setItem(MACHINE_KEY, machineId)
}

export function clearChosenMachine(): void {
	storage()?.removeItem(MACHINE_KEY)
}
