import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { parseCommandText } from "../conversation"
import { normalizeClineMessage, normalizeClineMessages } from "../wire"

// The bridge forwards ProtoBus responses with JSON.stringify, so the enum tables
// in wire.ts must stay in lockstep with proto/cline/ui.proto and with the host's
// own enum → domain mapping. These tests read both files from the repo.
const HOST_ROOT = path.resolve(import.meta.dir, "../../../..")
const uiProto = readFileSync(path.join(HOST_ROOT, "proto/cline/ui.proto"), "utf8")
const hostConversions = readFileSync(path.join(HOST_ROOT, "src/shared/proto-conversions/cline-message.ts"), "utf8")

/** Members of `enum <name> { ... }` in ui.proto (reserved lines are skipped). */
function enumMembers(enumName: string): Array<{ name: string; value: number }> {
	const start = uiProto.indexOf(`enum ${enumName} {`)
	if (start === -1) {
		throw new Error(`enum ${enumName} not found in proto/cline/ui.proto`)
	}
	const body = uiProto.slice(start, uiProto.indexOf("}", start))
	const members: Array<{ name: string; value: number }> = []
	for (const line of body.split("\n")) {
		const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(\d+)\s*;/)
		if (match) {
			members.push({ name: match[1], value: Number(match[2]) })
		}
	}
	return members
}

/** `[ClineSay.TOOL_SAY]: "tool"` entries from the host's proto conversion. */
function hostDomainMap(enumName: "ClineAsk" | "ClineSay"): Record<number, string> {
	const members = enumMembers(enumName)
	const out: Record<number, string> = {}
	const pattern = new RegExp(`\\[${enumName}\\.([A-Z0-9_]+)\\]:\\s*"([a-z0-9_]+)"`, "g")
	for (const match of hostConversions.matchAll(pattern)) {
		const member = members.find((candidate) => candidate.name === match[1])
		if (member) {
			out[member.value] = match[2]
		}
	}
	return out
}

describe("normalizeClineMessage", () => {
	test("decodes the numeric enums the bridge sends", () => {
		// These are the rows the transcript used to show as raw FallbackRow JSON.
		const command = normalizeClineMessage({ ts: 10, type: 1, say: 10, text: "wc -l foo\nOutput:\n10 foo" })
		expect(command).toMatchObject({ ts: 10, type: "say", say: "command" })
		expect(parseCommandText(command.text)).toEqual({ command: "wc -l foo", output: "10 foo" })

		expect(normalizeClineMessage({ ts: 11, type: 1, say: 2, text: "{}" }).say).toBe("api_req_started")
		expect(normalizeClineMessage({ ts: 12, type: 1, say: 12, text: "{}" }).say).toBe("tool")
		expect(normalizeClineMessage({ ts: 13, type: 1, say: 5, text: "thinking" }).say).toBe("reasoning")
		expect(normalizeClineMessage({ ts: 14, type: 1, say: 4, text: "answer" }).say).toBe("text")
		expect(normalizeClineMessage({ ts: 15, type: 0, ask: 5, text: "{}" })).toMatchObject({
			type: "ask",
			ask: "tool",
		})
	})

	test("keeps the row's wall clock and the model's command sentence", () => {
		// `ts` is a message identity (a host-boot-seeded counter), not a time: the
		// row's "5 minutes ago" label and the command row's head both come from
		// these two fields, so they must survive the bridge's JSON hop.
		const row = normalizeClineMessage({
			ts: 1_700_000_000_123,
			type: 1,
			say: 10,
			text: "npm test\nOutput:\nok",
			createdAt: 1_700_000_050_000,
			commandDescription: "Run the unit tests to check the fix",
		})

		expect(row.createdAt).toBe(1_700_000_050_000)
		expect(row.commandDescription).toBe("Run the unit tests to check the fix")
		// A legacy host sends neither: no invented time, no invented sentence.
		const legacy = normalizeClineMessage({ ts: 5, type: 1, say: 4, text: "hi" })
		expect(legacy.createdAt).toBeUndefined()
		expect(legacy.commandDescription).toBeUndefined()
	})

	test("every proto enum member decodes to the host's domain string", () => {
		const asks = hostDomainMap("ClineAsk")
		for (const member of enumMembers("ClineAsk")) {
			expect(asks[member.value]).toBeDefined()
			expect(normalizeClineMessage({ ts: 1, type: 0, ask: member.value }).ask).toBe(asks[member.value])
			expect(normalizeClineMessage({ ts: 1, type: 0, ask: member.name }).ask).toBe(asks[member.value])
		}
		const says = hostDomainMap("ClineSay")
		for (const member of enumMembers("ClineSay")) {
			expect(says[member.value]).toBeDefined()
			expect(normalizeClineMessage({ ts: 1, type: 1, say: member.value }).say).toBe(says[member.value])
			expect(normalizeClineMessage({ ts: 1, type: 1, say: member.name }).say).toBe(says[member.value])
		}
	})

	test("decodes ClineMessageType numbers and names", () => {
		expect(normalizeClineMessage({ ts: 1, type: 0, ask: 0 }).type).toBe("ask")
		expect(normalizeClineMessage({ ts: 1, type: 1, say: 4 }).type).toBe("say")
		expect(normalizeClineMessage({ ts: 1, type: "ASK", ask: "followup" }).type).toBe("ask")
		expect(normalizeClineMessage({ ts: 1, type: "SAY", say: "text" }).type).toBe("say")
	})

	test("passes domain strings through unchanged", () => {
		expect(normalizeClineMessage({ ts: 1, type: "say", say: "tool", text: "{}" })).toMatchObject({
			type: "say",
			say: "tool",
		})
		expect(normalizeClineMessage({ ts: 2, type: "ask", ask: "followup", text: "hi" })).toMatchObject({
			type: "ask",
			ask: "followup",
		})
	})

	test("keeps payload fields and drops empty proto defaults", () => {
		const message = normalizeClineMessage({
			ts: 5,
			type: 1,
			say: 4,
			text: "hello",
			reasoning: "why",
			partial: true,
			images: ["data:image/png;base64,AAA"],
			files: [],
			seq: 9,
			epoch: 2,
		})
		expect(message).toEqual({
			ts: 5,
			type: "say",
			say: "text",
			text: "hello",
			reasoning: "why",
			partial: true,
			images: ["data:image/png;base64,AAA"],
			seq: 9,
			epoch: 2,
		})
	})

	test("normalizeClineMessages tolerates non-arrays and keeps order", () => {
		expect(normalizeClineMessages(undefined)).toEqual([])
		expect(
			normalizeClineMessages([
				{ ts: 2, type: 1, say: 4 },
				{ ts: 1, type: 1, say: 4 },
			]).map((message) => message.ts),
		).toEqual([2, 1])
	})
})
