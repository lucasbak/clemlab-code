import { describe, expect, it } from "bun:test"
import type { ClineMessage } from "@/shared/ExtensionMessage"
import { mirrorRole, mirrorText, TranscriptMirror } from "../mirror"

function say(kind: string, text: string, ts: number, partial = false): ClineMessage {
	return { ts, type: "say", say: kind as ClineMessage["say"], text, partial }
}

function ask(kind: string, text: string, ts: number): ClineMessage {
	return { ts, type: "ask", ask: kind as ClineMessage["ask"], text }
}

/** A transport that records the frames and lets the test answer them. */
function recorder() {
	const frames: Record<string, unknown>[] = []
	let online = true
	return {
		frames,
		setOnline(next: boolean) {
			online = next
		},
		transport: {
			send(frame: object) {
				if (!online) {
					return false
				}
				frames.push(frame as Record<string, unknown>)
				return true
			},
		},
	}
}

describe("mirrorRole", () => {
	it("maps the transcript rows the human saw and leaves the internal ones out", () => {
		expect(mirrorRole(say("task", "fix it", 1))).toBe("user")
		expect(mirrorRole(say("user_feedback", "try again", 2))).toBe("user")
		expect(mirrorRole(say("text", "done", 3))).toBe("assistant")
		expect(mirrorRole(ask("followup", "which file?", 4))).toBe("assistant")
		expect(mirrorRole(say("tool", "read_file", 5))).toBe("tool")
		expect(mirrorRole(say("command_output", "ok", 6))).toBe("tool")
		for (const internal of [say("api_req_started", "{}", 7), say("reasoning", "hmm", 8), say("error", "boom", 9)]) {
			expect(mirrorRole(internal)).toBeUndefined()
		}
	})

	it("cuts a message at the 64 KiB cap and says so", () => {
		const short = mirrorText("hello")
		expect(short).toEqual({ content: "hello", truncated: false })
		const long = mirrorText("x".repeat(70_000))
		expect(long.content).toHaveLength(65536)
		expect(long.truncated).toBe(true)
	})
})

describe("TranscriptMirror", () => {
	it("sends the new messages in transcript order with their own sequence numbers", () => {
		const { frames, transport } = recorder()
		const mirror = new TranscriptMirror(transport)
		mirror.observe("task-1", [say("task", "fix the freeze", 100), say("text", "on it", 101)])
		expect(frames).toHaveLength(1)
		expect(frames[0]).toEqual({
			type: "mirror",
			chat_ref: "task-1",
			messages: [
				{ seq: 1, role: "user", content: "fix the freeze" },
				{ seq: 2, role: "assistant", content: "on it" },
			],
		})
	})

	it("waits for the platform's answer before sending the next batch, and resumes from it", () => {
		const { frames, transport } = recorder()
		const mirror = new TranscriptMirror(transport)
		mirror.observe("task-1", [say("task", "one", 1)])
		mirror.observe("task-1", [say("text", "two", 2)]) // still in flight: nothing more is sent yet
		expect(frames).toHaveLength(1)
		mirror.handleAnswer({ type: "mirrored", chat_ref: "task-1", up_to_seq: 1, stored: 1 })
		expect(frames).toHaveLength(2)
		expect((frames[1].messages as { seq: number }[]).map((m) => m.seq)).toEqual([2])
		mirror.handleAnswer({ type: "mirrored", chat_ref: "task-1", up_to_seq: 2, stored: 1 })
	})

	it("does not mirror a message twice, and never mirrors a streaming one", () => {
		const { frames, transport } = recorder()
		const mirror = new TranscriptMirror(transport)
		mirror.observe("task-1", [say("task", "hello", 1), say("text", "partial answer", 2, true)])
		expect(frames[0].messages).toEqual([{ seq: 1, role: "user", content: "hello" }])
		mirror.handleAnswer({ type: "mirrored", chat_ref: "task-1", up_to_seq: 1, stored: 1 })
		mirror.observe("task-1", [say("task", "hello", 1), say("text", "partial answer", 2, true)])
		mirror.observe("task-1", [say("task", "hello", 1), say("text", "final answer", 2, false)])
		expect(frames).toHaveLength(2)
		expect(frames[1].messages).toEqual([{ seq: 2, role: "assistant", content: "final answer" }])
	})

	it("keeps the batch when the tunnel is offline and sends it when it resumes", () => {
		const { frames, setOnline, transport } = recorder()
		const mirror = new TranscriptMirror(transport)
		setOnline(false)
		mirror.observe("task-1", [say("task", "one", 1)])
		expect(frames).toHaveLength(0)
		setOnline(true)
		mirror.resume()
		expect(frames).toHaveLength(1)
		expect((frames[0].messages as { content: string }[]).map((m) => m.content)).toEqual(["one"])
	})

	it("re-sends a batch the platform refused, and tells the caller why", () => {
		const { frames, transport } = recorder()
		const refusals: string[] = []
		const mirror = new TranscriptMirror(transport)
		mirror.onRefused = (_chatRef, reason) => refusals.push(reason)
		mirror.observe("task-1", [say("task", "one", 1)])
		mirror.handleAnswer({ type: "error", error: "unknown_session", chat_ref: "task-1" })
		expect(refusals).toEqual(["unknown_session"])
		mirror.resume()
		expect(frames).toHaveLength(2)
		expect((frames[1].messages as { seq: number }[])[0].seq).toBe(1)
	})

	it("continues the numbering from what the platform already holds after a restart", () => {
		const { frames, transport } = recorder()
		const mirror = new TranscriptMirror(transport)
		const before = [say("task", "one", 1), say("text", "two", 2)]
		mirror.seed("task-1", 2, before)
		mirror.observe("task-1", [...before, say("task", "three", 3)])
		expect(frames).toHaveLength(1)
		expect(frames[0].messages).toEqual([{ seq: 3, role: "user", content: "three" }])
	})
})
