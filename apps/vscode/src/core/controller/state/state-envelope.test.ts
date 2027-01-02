import { describe, expect, it, vi } from "vitest"
import type { ExtensionState } from "@/shared/ExtensionMessage"
import { buildStateEnvelope, estimateTranscriptBytes, STATE_INLINE_LIMIT_BYTES } from "./state-envelope"

function makeState(overrides: Partial<ExtensionState> = {}): ExtensionState {
	return {
		version: "1.0.0",
		clineMessages: [],
		...overrides,
	} as unknown as ExtensionState
}

function bigTranscript(count: number, textLength = 500): ExtensionState["clineMessages"] {
	return Array.from({ length: count }, (_, i) => ({
		ts: i + 1,
		type: "say" as const,
		say: "text" as const,
		text: "x".repeat(textLength),
		seq: i + 1,
		epoch: 3,
	}))
}

describe("state-envelope", () => {
	it("inlines a small transcript unchanged", () => {
		const messages = bigTranscript(3, 10)
		const state = makeState({ clineMessages: messages, epoch: 2 })

		const snapshot = buildStateEnvelope(state)

		expect(snapshot.messagesOmitted).toBe(false)
		expect(snapshot.messageCount).toBe(3)
		expect(snapshot.messagesEpoch).toBe(2)
		expect(JSON.parse(snapshot.stateJson).clineMessages).toHaveLength(3)
	})

	it("omits the transcript when the serialized state exceeds the inline limit", () => {
		const messages = bigTranscript(4_000)
		const state = makeState({ clineMessages: messages, epoch: 7 })

		const snapshot = buildStateEnvelope(state)

		expect(snapshot.messagesOmitted).toBe(true)
		expect(snapshot.messageCount).toBe(4_000)
		expect(snapshot.messagesEpoch).toBe(7)
		expect(Buffer.byteLength(snapshot.stateJson, "utf8")).toBeLessThan(STATE_INLINE_LIMIT_BYTES)
		const parsed = JSON.parse(snapshot.stateJson)
		expect(parsed.clineMessages).toEqual([])
		expect(parsed.messagesOmitted).toBe(true)
		expect(parsed.messageCount).toBe(4_000)
	})

	it("keeps the producer's omission decision and count without re-serializing messages", () => {
		const state = makeState({ clineMessages: [], epoch: 4, messagesOmitted: true, messageCount: 5_000 })

		const snapshot = buildStateEnvelope(state)

		expect(snapshot.messagesOmitted).toBe(true)
		expect(snapshot.messageCount).toBe(5_000)
		expect(snapshot.messagesEpoch).toBe(4)
		expect(JSON.parse(snapshot.stateJson).clineMessages).toEqual([])
	})

	it("estimates transcript size from text and reasoning without serializing", () => {
		const estimate = estimateTranscriptBytes([{ text: "a".repeat(100), reasoning: "b".repeat(50) }, { text: "c".repeat(10) }])
		// 2 messages of fixed overhead + 100 + 50 + 10 characters
		expect(estimate).toBeGreaterThan(160)
		expect(estimate).toBeLessThan(1_000)
	})

	it("decides from the estimate, so an oversized transcript is never serialized in full", () => {
		const messages = bigTranscript(4_000)
		const state = makeState({ clineMessages: messages, epoch: 7 })
		const stringify = vi.spyOn(JSON, "stringify")

		const snapshot = buildStateEnvelope(state)

		// One stringify, of the stripped state: the multi-megabyte string the
		// envelope exists to avoid was never allocated.
		expect(stringify).toHaveBeenCalledTimes(1)
		expect((stringify.mock.calls[0][0] as ExtensionState).clineMessages).toEqual([])
		expect(snapshot.messagesOmitted).toBe(true)
		expect(snapshot.messageCount).toBe(4_000)
		stringify.mockRestore()
	})
})
