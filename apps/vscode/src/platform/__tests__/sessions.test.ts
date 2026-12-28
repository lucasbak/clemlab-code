import { describe, expect, it } from "bun:test"
import { CODE_SESSIONS_PATH, type CodeSession } from "../protocol"
import { CodeSessionClient, PlatformRefused } from "../sessions"

const SESSION: CodeSession = {
	id: "3f1d1a4e-1a2b-4c5d-8e9f-0a1b2c3d4e5f",
	conversation_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
	chat_ref: "task-42",
	machine_id: "6f1c5a5e-6a2b-4a3f-9a8e-3d0e5f7b9c11",
	machine_label: "lucas-macbook",
	workspace: "/Users/lucas/clemlab-code",
	title: "fix the freeze",
	status: "open",
	executor: "local",
	message_count: 0,
	mirror_seq: 0,
	mirrored_at: null,
	last_seen_at: "2026-12-28T10:00:00Z",
	created_at: "2026-12-28T10:00:00Z",
	live: true,
}

const BODY = {
	chat_ref: "task-42",
	machine_id: SESSION.machine_id,
	machine_label: "lucas-macbook",
	workspace: "/Users/lucas/clemlab-code",
	title: "fix the freeze",
	status: "open" as const,
	executor: "local" as const,
}

describe("CodeSessionClient", () => {
	it("registers a conversation with the bearer token and reads the answer back", async () => {
		const calls: { url: string; init?: RequestInit }[] = []
		const client = new CodeSessionClient("https://builder22.clemlab.internal/", "cai_platform_token", async (url, init) => {
			calls.push({ url, init })
			return new Response(JSON.stringify({ session: SESSION }), { status: 200 })
		})
		const saved = await client.register(BODY)
		expect(saved.chat_ref).toBe("task-42")
		expect(calls[0].url).toBe(`https://builder22.clemlab.internal${CODE_SESSIONS_PATH}`)
		expect(calls[0].init?.method).toBe("POST")
		expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer cai_platform_token")
		expect(JSON.parse(calls[0].init?.body as string)).toEqual(BODY)
	})

	it("lists the caller's own sessions", async () => {
		const client = new CodeSessionClient(
			"https://platform.test",
			"cai_platform_token",
			async () => new Response(JSON.stringify({ sessions: [SESSION] }), { status: 200 }),
		)
		const sessions = await client.list()
		expect(sessions.map((s) => s.chat_ref)).toEqual(["task-42"])
	})

	it("turns a platform refusal into PlatformRefused with its status and error code", async () => {
		const client = new CodeSessionClient(
			"https://platform.test",
			"cai_dead_token",
			async () => new Response(JSON.stringify({ error: "unknown_token" }), { status: 401 }),
		)
		await expect(client.register(BODY)).rejects.toThrow(PlatformRefused)
		try {
			await client.register(BODY)
		} catch (error) {
			expect(error instanceof PlatformRefused && error.status).toBe(401)
			expect(error instanceof PlatformRefused && error.reason).toBe("unknown_token")
		}
	})

	it("reports a platform that cannot be reached as unreachable, not as a refusal", async () => {
		const client = new CodeSessionClient("https://platform.test", "cai_platform_token", async () => {
			throw new Error("getaddrinfo ENOTFOUND platform.test")
		})
		try {
			await client.list()
			throw new Error("expected a refusal")
		} catch (error) {
			expect(error instanceof PlatformRefused && error.status).toBe(0)
			expect(error instanceof PlatformRefused && error.reason).toBe("unreachable")
		}
	})
})
