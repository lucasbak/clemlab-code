import type { PairResponse } from "./protocol"

/**
 * Extracts a pairing code from a URL fragment such as `#pair=123456`.
 *
 * The pairing QR encodes `<publicUrl>#pair=<code>`, so the code rides in the
 * fragment: browsers never send fragments to the server, which keeps the code
 * out of Caddy's and the bridge's access logs. Returns the six digits, or null
 * when the fragment carries no valid code.
 */
export function parsePairHash(hash: string): string | null {
	const trimmed = hash.trim().replace(/^#/, "")
	if (!trimmed) {
		return null
	}
	for (const part of trimmed.split("&")) {
		const separator = part.indexOf("=")
		if (separator === -1) {
			continue
		}
		const key = part.slice(0, separator)
		const value = part.slice(separator + 1)
		if (key === "pair" && /^\d{6}$/.test(value)) {
			return value
		}
	}
	return null
}

export class PairingError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message)
		this.name = "PairingError"
	}
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** Exchanges a single-use pairing code for a long-lived device token. */
export async function pairDevice(
	baseUrl: string,
	code: string,
	deviceName: string,
	fetchImpl: FetchLike = (globalThis as any).fetch,
): Promise<PairResponse> {
	let response: Response
	try {
		response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/pair`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: code.trim(), deviceName: deviceName.trim() || undefined }),
		})
	} catch {
		throw new PairingError(`Could not reach ${baseUrl}. Is the bridge armed and on the same network?`)
	}
	const body: any = await response.json().catch(() => null)
	if (!response.ok || !body?.token) {
		throw new PairingError(describePairError(body?.error, response.status), body?.error)
	}
	return body as PairResponse
}

function describePairError(code: string | undefined, status: number): string {
	switch (code) {
		case "pairing_not_active":
			return 'No pairing code is active. Run "Clemlab Code: Remote: Pair a Device" in VS Code, then try again.'
		case "invalid_code":
			return "That pairing code is wrong or has expired."
		case "bad_request":
			return "The bridge rejected the pairing request."
		default:
			return `Pairing failed (HTTP ${status}).`
	}
}
