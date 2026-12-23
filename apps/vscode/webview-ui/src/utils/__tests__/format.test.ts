import { describe, expect, it } from "vitest"
import { formatRelativeTime } from "../format"

describe("formatRelativeTime", () => {
	const now = Date.UTC(2026, 0, 20, 12, 0, 0)

	it("reads just now under a minute", () => {
		expect(formatRelativeTime(now - 30_000, now)).toBe("just now")
		expect(formatRelativeTime(now, now)).toBe("just now")
	})

	it("counts minutes, hours and days like the remote UI's recents list", () => {
		expect(formatRelativeTime(now - 48 * 60_000, now)).toBe("48m")
		expect(formatRelativeTime(now - 5 * 3_600_000, now)).toBe("5h")
		expect(formatRelativeTime(now - 19 * 86_400_000, now)).toBe("19d")
	})

	it("falls back to a locale date past a month and blanks a missing stamp", () => {
		expect(formatRelativeTime(now - 45 * 86_400_000, now)).toBe(new Date(now - 45 * 86_400_000).toLocaleDateString())
		expect(formatRelativeTime(0, now)).toBe("")
	})
})
