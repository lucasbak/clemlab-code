import { describe, expect, it } from "vitest"
import { formatMessageTime } from "../MessageActions"

describe("formatMessageTime", () => {
	it("returns an empty string for missing or invalid timestamps", () => {
		expect(formatMessageTime(undefined)).toBe("")
		expect(formatMessageTime(Number.NaN)).toBe("")
	})

	it("formats a timestamp as a local clock time", () => {
		const ts = new Date(2026, 0, 2, 14, 5).getTime()
		expect(formatMessageTime(ts)).toMatch(/\d{1,2}:\d{2}/)
	})
})
