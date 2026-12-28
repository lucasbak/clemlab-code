import { CODE_SESSIONS_PATH, type CodeSession, type CodeSessionRegistration } from "./protocol"

/** The platform refused a call: `status` is the HTTP status, `reason` the error code it answered. */
export class PlatformRefused extends Error {
	constructor(
		readonly status: number,
		readonly reason: string,
		readonly detail?: string,
	) {
		super(detail ? `${reason}: ${detail}` : reason)
		this.name = "PlatformRefused"
	}
}

/** The subset of `fetch` the session client needs (tests pass their own). */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * The session registry client: `POST /code/v1/sessions` to register or refresh a
 * conversation the extension hosts, `GET /code/v1/sessions` to read them back.
 *
 * Every call carries the personal access token from the platform sign-in as a
 * bearer credential; the platform answers 401 for a dead token, 403 for a token
 * without `code:use` or a client that is not an approved, enabled IDE client.
 */
export class CodeSessionClient {
	constructor(
		private readonly baseUrl: string,
		private readonly token: string,
		private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
	) {}

	/** The caller's own sessions, newest first. */
	async list(): Promise<CodeSession[]> {
		const body = await this.call<{ sessions: CodeSession[] }>("GET", CODE_SESSIONS_PATH)
		return body.sessions
	}

	/** Registers a conversation, or refreshes the one already registered for its `chat_ref`. */
	async register(session: CodeSessionRegistration): Promise<CodeSession> {
		const body = await this.call<{ session: CodeSession }>("POST", CODE_SESSIONS_PATH, session)
		return body.session
	}

	private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${this.token}`,
			Accept: "application/json",
		}
		if (body !== undefined) {
			headers["Content-Type"] = "application/json"
		}
		const url = `${this.baseUrl.replace(/\/+$/, "")}${path}`
		let response: Response
		try {
			response = await this.fetchImpl(url, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
			})
		} catch (error) {
			throw new PlatformRefused(0, "unreachable", error instanceof Error ? error.message : String(error))
		}
		const text = await response.text()
		let payload: any
		try {
			payload = text ? JSON.parse(text) : {}
		} catch {
			payload = {}
		}
		if (!response.ok) {
			throw new PlatformRefused(response.status, payload?.error ?? `http_${response.status}`, payload?.detail)
		}
		return payload as T
	}
}
