import type { ClineMessage, TurnState } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { isOptionsAskActive, isPendingAsk } from "./chat-view/shared/buttonConfig"

const followup: ClineMessage = {
	ts: 2,
	type: "ask",
	ask: "followup",
	text: JSON.stringify({ question: "Which?", options: ["A", "B"] }),
}

describe("isOptionsAskActive", () => {
	it("activates only the authoritative follow-up anchor", () => {
		const turnState: TurnState = { phase: "awaiting_followup", anchorTs: followup.ts, seq: 3 }

		expect(isOptionsAskActive(followup, turnState, false, undefined)).toBe(true)
	})

	it("does not reactivate a historical unselected row during API recovery", () => {
		const turnState: TurnState = { phase: "error", anchorTs: 4, seq: 5 }

		expect(isOptionsAskActive(followup, turnState, false, undefined)).toBe(false)
	})

	it("does not activate a different follow-up anchor", () => {
		const turnState: TurnState = { phase: "awaiting_followup", anchorTs: 4, seq: 5 }

		expect(isOptionsAskActive(followup, turnState, false, undefined)).toBe(false)
	})

	it("keeps the last-message fallback when TurnState is unavailable", () => {
		expect(isOptionsAskActive(followup, undefined, true, followup)).toBe(true)
		expect(isOptionsAskActive(followup, undefined, false, followup)).toBe(false)
	})
})

describe("isPendingAsk", () => {
	it("activates the ask the authoritative turn state anchors", () => {
		const turnState: TurnState = { phase: "awaiting_followup", anchorTs: followup.ts, seq: 3 }

		expect(isPendingAsk(followup, turnState, false, undefined)).toBe(true)
	})

	it("activates an approval ask anchored while the turn awaits approval", () => {
		const approval: ClineMessage = { ts: 7, type: "ask", ask: "command", text: "ls" }
		const turnState: TurnState = { phase: "awaiting_approval", anchorTs: approval.ts, seq: 4 }

		expect(isPendingAsk(approval, turnState, false, undefined)).toBe(true)
		expect(isPendingAsk(followup, turnState, false, undefined)).toBe(false)
	})

	it("does not activate a historical ask while the turn streams", () => {
		const turnState: TurnState = { phase: "streaming", anchorTs: followup.ts, seq: 5 }

		// Not the tail, and streaming is not a waiting phase: the anchor does not
		// re-arm an ask the user already answered.
		expect(isPendingAsk(followup, turnState, false, followup)).toBe(false)
	})

	it("falls back to a non-partial ask at the tail when TurnState is unavailable", () => {
		expect(isPendingAsk(followup, undefined, true, followup)).toBe(true)
		expect(isPendingAsk(followup, undefined, false, followup)).toBe(false)
		expect(isPendingAsk({ ...followup, partial: true }, undefined, true, followup)).toBe(false)
		expect(isPendingAsk({ ts: 9, type: "say", say: "text", text: "hi" }, undefined, true, followup)).toBe(false)
	})
})
