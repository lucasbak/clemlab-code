import { describe, expect, test } from "bun:test"
import { parsePairHash } from "../pairing"

describe("parsePairHash", () => {
	test("reads a six-digit code from #pair=", () => {
		expect(parsePairHash("#pair=042137")).toBe("042137")
		expect(parsePairHash("pair=123456")).toBe("123456")
		expect(parsePairHash("#from=qr&pair=999999")).toBe("999999")
	})

	test("ignores fragments without a valid code", () => {
		expect(parsePairHash("")).toBeNull()
		expect(parsePairHash("#")).toBeNull()
		expect(parsePairHash("#pair=")).toBeNull()
		expect(parsePairHash("#pair=12345")).toBeNull()
		expect(parsePairHash("#pair=1234567")).toBeNull()
		expect(parsePairHash("#pair=12a456")).toBeNull()
		expect(parsePairHash("#other=123456")).toBeNull()
		expect(parsePairHash("#pair")).toBeNull()
	})
})
