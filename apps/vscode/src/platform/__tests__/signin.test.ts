import { describe, expect, it } from "bun:test"
import crypto from "node:crypto"
import { CODE_CLIENT_ID, OAUTH_AUTHORIZE_PATH, OAUTH_TOKEN_PATH } from "../protocol"
import { authorizeUrl, pkce, SignInRefused, signIn } from "../signin"

const ORIGIN = "https://builder22.clemlab.internal"

const TOKEN_ANSWER = {
	platform: { token: "cai_signed_in_token", scopes: ["code:use", "knowledge:read"], expires_at: "2027-01-04T10:00:00Z" },
	principal: { id: "6f1c5a5e-6a2b-4a3f-9a8e-3d0e5f7b9c11", name: "Lucas" },
	gateway: { key: "gw_key_not_kept" },
}

function b64url(data: string): string {
	return crypto.createHash("sha256").update(data, "ascii").digest("base64url")
}

/** A browser that allows the sign-in: it hands the code and the state back to the loopback listener. */
function allowingBrowser(code = "clc_test_code") {
	let opened: string | undefined
	return {
		get opened() {
			return opened
		},
		openUrl: async (url: string) => {
			opened = url
			const query = new URL(url).searchParams
			const answer = await fetch(`${query.get("redirect_uri")}?code=${code}&state=${query.get("state")}`)
			expect(answer.status).toBe(200)
			expect(await answer.text()).toContain("Signed in")
		},
	}
}

describe("signin (ADR-0035)", () => {
	it("derives the S256 challenge the platform checks from the verifier", () => {
		const { verifier, challenge } = pkce()
		expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/)
		expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
		expect(challenge).toBe(b64url(verifier))
		expect(pkce().verifier).not.toBe(verifier)
	})

	it("builds the platform's sign-in page URL with the client, the loopback redirect and S256", () => {
		const url = authorizeUrl(`${ORIGIN}/`, {
			redirectUri: "http://127.0.0.1:53123/callback",
			state: "s".repeat(24),
			challenge: "c".repeat(43),
			clientVersion: "4.1.64",
		})
		expect(url.startsWith(`${ORIGIN}${OAUTH_AUTHORIZE_PATH}?`)).toBe(true)
		const query = new URL(url).searchParams
		expect(query.get("response_type")).toBe("code")
		expect(query.get("client_id")).toBe(CODE_CLIENT_ID)
		expect(query.get("redirect_uri")).toBe("http://127.0.0.1:53123/callback")
		expect(query.get("state")).toBe("s".repeat(24))
		expect(query.get("code_challenge")).toBe("c".repeat(43))
		expect(query.get("code_challenge_method")).toBe("S256")
		expect(query.get("client_version")).toBe("4.1.64")
	})

	it("opens the sign-in page, takes the code on the loopback listener and exchanges it for the token", async () => {
		const browser = allowingBrowser()
		const exchange: { url: string; init?: RequestInit }[] = []
		const signed = await signIn(ORIGIN, {
			openUrl: browser.openUrl,
			fetchImpl: async (url, init) => {
				exchange.push({ url, init })
				return new Response(JSON.stringify(TOKEN_ANSWER), { status: 200 })
			},
		})
		expect(signed.token).toBe("cai_signed_in_token")
		expect(signed.scopes).toEqual(["code:use", "knowledge:read"])
		expect(signed.principal?.name).toBe("Lucas")
		expect(signed.expiresAt).toBe("2027-01-04T10:00:00Z")

		const opened = new URL(browser.opened!)
		const challenge = opened.searchParams.get("code_challenge")!
		expect(exchange).toHaveLength(1)
		expect(exchange[0].url).toBe(`${ORIGIN}${OAUTH_TOKEN_PATH}`)
		expect(exchange[0].init?.method).toBe("POST")
		expect((exchange[0].init?.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded")
		const form = new URLSearchParams(exchange[0].init?.body as string)
		expect(form.get("grant_type")).toBe("authorization_code")
		expect(form.get("code")).toBe("clc_test_code")
		expect(form.get("client_id")).toBe(CODE_CLIENT_ID)
		expect(form.get("redirect_uri")).toBe(opened.searchParams.get("redirect_uri"))
		// the verifier never leaves the editor, and it is the one the challenge was made from
		expect(b64url(form.get("code_verifier")!)).toBe(challenge)
	})

	it("reports a cancelled sign-in as access_denied and exchanges nothing", async () => {
		let calls = 0
		await expect(
			signIn(ORIGIN, {
				openUrl: async (url) => {
					const query = new URL(url).searchParams
					await fetch(`${query.get("redirect_uri")}?error=access_denied&state=${query.get("state")}`)
				},
				fetchImpl: async () => {
					calls++
					return new Response("{}", { status: 200 })
				},
			}),
		).rejects.toThrow(SignInRefused)
		expect(calls).toBe(0)
	})

	it("refuses an answer that does not carry this sign-in's state", async () => {
		try {
			await signIn(ORIGIN, {
				openUrl: async (url) => {
					const query = new URL(url).searchParams
					await fetch(`${query.get("redirect_uri")}?code=clc_stolen&state=not-this-sign-in-state`)
				},
				fetchImpl: async () => new Response(JSON.stringify(TOKEN_ANSWER), { status: 200 }),
			})
			throw new Error("expected a refusal")
		} catch (error) {
			expect(error instanceof SignInRefused && error.reason).toBe("state_mismatch")
		}
	})

	it("turns a refused exchange into SignInRefused with the platform's error code", async () => {
		try {
			await signIn(ORIGIN, {
				openUrl: allowingBrowser("clc_used_code").openUrl,
				fetchImpl: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
			})
			throw new Error("expected a refusal")
		} catch (error) {
			expect(error instanceof SignInRefused && error.reason).toBe("invalid_grant")
		}
	})

	it("reports an unreachable platform rather than a refusal", async () => {
		try {
			await signIn(ORIGIN, {
				openUrl: allowingBrowser().openUrl,
				fetchImpl: async () => {
					throw new Error("getaddrinfo ENOTFOUND builder22.clemlab.internal")
				},
			})
			throw new Error("expected a refusal")
		} catch (error) {
			expect(error instanceof SignInRefused && error.reason).toBe("unreachable")
		}
	})

	it("gives up when the browser never comes back", async () => {
		try {
			await signIn(ORIGIN, { openUrl: () => {}, timeoutMs: 30 })
			throw new Error("expected a refusal")
		} catch (error) {
			expect(error instanceof SignInRefused && error.reason).toBe("timeout")
		}
	})
})
