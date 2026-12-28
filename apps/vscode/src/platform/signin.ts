/**
 * The Clemlab Code sign-in in the extension (ADR-0035): OAuth 2.0 authorization
 * code with PKCE, `S256` only.
 *
 * The extension is a public client. It generates a `state` and a PKCE verifier,
 * listens on the loopback interface (`http://127.0.0.1:<port>/callback`, RFC 8252
 * section 7.3), opens the platform's own sign-in page in the browser — where the
 * password and the authenticator code stay, on the platform's origin — and then
 * exchanges the code the page hands back for a personal access token. No refresh
 * token: when the token expires the human signs in again.
 *
 * The verifier never leaves this process; the code is useless without it.
 */

import crypto from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { CODE_CLIENT_ID, OAUTH_AUTHORIZE_PATH, OAUTH_TOKEN_PATH } from "./protocol"
import type { FetchLike } from "./sessions"

/** How long the browser has to come back to the loopback listener (one sign-in). */
const DEFAULT_TIMEOUT_MS = 5 * 60_000

/** The page the browser lands on when the code reached the editor. */
const DONE_PAGE =
	"<!doctype html><meta charset=utf-8><title>Clemlab Code</title>" +
	"<p>Signed in. You can close this tab and return to the editor.</p>"
const FAILED_PAGE =
	"<!doctype html><meta charset=utf-8><title>Clemlab Code</title>" +
	"<p>The sign-in did not complete. Return to the editor and try again.</p>"

/** What a completed sign-in gives the extension: the personal access token and what it carries. */
export interface SignedIn {
	token: string
	scopes: string[]
	expiresAt?: string
	principal?: { id: string; name: string }
}

/** The sign-in failed or was refused: `reason` is the platform's error code (`access_denied`, `invalid_grant`, …). */
export class SignInRefused extends Error {
	constructor(
		readonly reason: string,
		readonly detail?: string,
	) {
		super(detail ? `${reason}: ${detail}` : reason)
		this.name = "SignInRefused"
	}
}

export interface SignInDeps {
	/** Opens the platform's sign-in page in the human's browser. */
	openUrl: (url: string) => void | Promise<void>
	/** The code exchange (tests pass their own). */
	fetchImpl?: FetchLike
	/** How long to wait for the browser to come back on the loopback listener. */
	timeoutMs?: number
	/** The extension version the request declares (`client_version`). */
	clientVersion?: string
}

/** The PKCE pair of RFC 7636: a verifier from its alphabet and the S256 challenge (base64url, no padding). */
export function pkce(): { verifier: string; challenge: string } {
	const verifier = crypto.randomBytes(48).toString("base64url") // 64 chars of [A-Za-z0-9_-]
	const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url")
	return { verifier, challenge }
}

/** The platform's sign-in page for this request: `response_type=code`, the client, the loopback redirect and S256. */
export function authorizeUrl(
	origin: string,
	params: { redirectUri: string; state: string; challenge: string; clientVersion?: string },
): string {
	const query = new URLSearchParams({
		response_type: "code",
		client_id: CODE_CLIENT_ID,
		redirect_uri: params.redirectUri,
		state: params.state,
		code_challenge: params.challenge,
		code_challenge_method: "S256",
	})
	if (params.clientVersion) {
		query.set("client_version", params.clientVersion)
	}
	return `${origin.replace(/\/+$/, "")}${OAUTH_AUTHORIZE_PATH}?${query.toString()}`
}

interface Loopback {
	port: number
	/** The query parameters of the one callback the browser makes; rejects on timeout. */
	callback: Promise<URLSearchParams>
	close(): Promise<void>
}

/** Listens on 127.0.0.1 on an ephemeral port for the browser's single callback. */
async function openLoopback(timeoutMs: number): Promise<Loopback> {
	let settle: (params: URLSearchParams) => void = () => {}
	let fail: (error: Error) => void = () => {}
	const callback = new Promise<URLSearchParams>((resolve, reject) => {
		settle = resolve
		fail = reject
	})
	void callback.catch(() => {}) // an abandoned sign-in must not surface as an unhandled rejection

	let timer: ReturnType<typeof setTimeout> | undefined
	const server = http.createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1")
		if (url.pathname !== "/callback") {
			response.writeHead(404, { "Content-Type": "text/plain" })
			response.end("not found")
			return
		}
		const ok = !url.searchParams.get("error") && Boolean(url.searchParams.get("code"))
		response.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			Connection: "close", // one answer, then the listener is done
		})
		response.end(ok ? DONE_PAGE : FAILED_PAGE)
		if (timer) {
			clearTimeout(timer)
		}
		settle(url.searchParams)
	})
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => resolve())
	})
	const port = (server.address() as AddressInfo).port
	timer = setTimeout(() => fail(new SignInRefused("timeout", "the browser did not come back to the editor")), timeoutMs)
	return {
		port,
		callback,
		close: () =>
			new Promise<void>((resolve) => {
				if (timer) {
					clearTimeout(timer)
				}
				server.closeAllConnections?.()
				server.close(() => resolve())
			}),
	}
}

/**
 * Signs the human in (ADR-0035) and returns the personal access token.
 *
 * Opens the platform's sign-in page, waits on the loopback listener for the code,
 * checks the `state` it comes back with, and exchanges the code (with the verifier
 * that never leaves this process) for the token.
 */
export async function signIn(baseUrl: string, deps: SignInDeps): Promise<SignedIn> {
	const origin = baseUrl.replace(/\/+$/, "")
	const { verifier, challenge } = pkce()
	const state = crypto.randomBytes(24).toString("base64url") // 32 chars of [A-Za-z0-9_-]
	const loopback = await openLoopback(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
	try {
		const redirectUri = `http://127.0.0.1:${loopback.port}/callback`
		await deps.openUrl(authorizeUrl(origin, { redirectUri, state, challenge, clientVersion: deps.clientVersion }))
		const params = await loopback.callback
		if (params.get("state") !== state) {
			throw new SignInRefused("state_mismatch", "the answer did not carry this sign-in's state")
		}
		const error = params.get("error")
		if (error) {
			throw new SignInRefused(error, error === "access_denied" ? "the sign-in was cancelled in the browser" : undefined)
		}
		const code = params.get("code")
		if (!code) {
			throw new SignInRefused("invalid_response", "the answer carried no code")
		}
		return await exchange(origin, { code, redirectUri, verifier, fetchImpl: deps.fetchImpl })
	} finally {
		await loopback.close()
	}
}

/** `POST /oauth/token` (RFC 6749 form body): the code and the verifier are the proof; no cookie is sent. */
async function exchange(
	origin: string,
	request: { code: string; redirectUri: string; verifier: string; fetchImpl?: FetchLike },
): Promise<SignedIn> {
	const form = new URLSearchParams({
		grant_type: "authorization_code",
		code: request.code,
		redirect_uri: request.redirectUri,
		client_id: CODE_CLIENT_ID,
		code_verifier: request.verifier,
	})
	const fetchImpl = request.fetchImpl ?? ((url, init) => fetch(url, init))
	let response: Response
	try {
		response = await fetchImpl(`${origin}${OAUTH_TOKEN_PATH}`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: form.toString(),
		})
	} catch (error) {
		throw new SignInRefused("unreachable", error instanceof Error ? error.message : String(error))
	}
	const text = await response.text()
	let payload: any
	try {
		payload = text ? JSON.parse(text) : {}
	} catch {
		payload = {}
	}
	if (!response.ok) {
		throw new SignInRefused(payload?.error ?? `http_${response.status}`, payload?.detail)
	}
	const token = payload?.platform?.token
	if (typeof token !== "string" || !token) {
		throw new SignInRefused("invalid_response", "the platform answered without a token")
	}
	return {
		token,
		scopes: Array.isArray(payload.platform.scopes) ? payload.platform.scopes : [],
		expiresAt: payload.platform.expires_at,
		principal: payload.principal,
	}
}
