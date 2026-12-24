import { describe, expect, test } from "bun:test"
import { formatCompactionLabel, parseCompactionInfo } from "../compaction"

describe("compaction divider label", () => {
	test("names a compaction by its status when it carries no counters", () => {
		expect(formatCompactionLabel({ status: "started", mode: "auto" })).toBe("Auto compacting context")
		expect(formatCompactionLabel({ status: "started", mode: "manual" })).toBe("Compacting context")
		expect(formatCompactionLabel({ status: "skipped", mode: "auto" })).toBe("Compaction skipped")
		expect(formatCompactionLabel({ status: "failed", mode: "auto" })).toBe("Compaction failed")
		expect(formatCompactionLabel({ status: "cancelled", mode: "auto" })).toBe("Compaction cancelled")
	})

	test("reports the counters of a completed compaction", () => {
		expect(
			formatCompactionLabel({
				status: "completed",
				mode: "manual",
				tokensBefore: 48_200,
				tokensAfter: 3_100,
				messagesBefore: 42,
				messagesAfter: 12,
			}),
		).toBe("Context compacted (manual) · 48.2k → 3.1k tokens · 42 → 12 messages")
		expect(formatCompactionLabel({ status: "completed", mode: "auto" })).toBe("Context compacted")
	})

	test("ignores malformed payloads", () => {
		expect(parseCompactionInfo(undefined)).toBeUndefined()
		expect(parseCompactionInfo("not json")).toBeUndefined()
		expect(parseCompactionInfo(JSON.stringify({ tokensBefore: 1 }))).toBeUndefined()
		expect(parseCompactionInfo(JSON.stringify({ status: "started", mode: "auto" }))).toEqual({
			status: "started",
			mode: "auto",
		})
	})
})
