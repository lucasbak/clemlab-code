import type { ClineMessage } from "@shared/ExtensionMessage"
import { describe, expect, it, vi } from "vitest"
import { MessageIdMinter } from "./message-id-minter"
import { SdkMessageCoordinator } from "./sdk-message-coordinator"
import { createTaskProxy } from "./task-proxy"

vi.mock("./webview-grpc-bridge", () => ({
	pushMessageToWebview: vi.fn().mockResolvedValue(undefined),
}))

describe("SdkMessageCoordinator", () => {
	it("registers and removes session event listeners", () => {
		const coordinator = new SdkMessageCoordinator({ getTask: () => undefined })
		const listener = vi.fn()
		const event = { type: "status", payload: { sessionId: "s1", status: "running" } }
		const messages = [{ ts: 1, type: "say" as const, say: "text" as const, text: "hello", partial: false }]

		const unsubscribe = coordinator.onSessionEvent(listener)
		// biome-ignore lint/suspicious/noExplicitAny: test-only event shape
		coordinator.emitSessionEvents(messages, event as any)
		unsubscribe()
		// biome-ignore lint/suspicious/noExplicitAny: test-only event shape
		coordinator.emitSessionEvents(messages, event as any)

		expect(listener).toHaveBeenCalledTimes(1)
		expect(listener).toHaveBeenCalledWith(messages, event)
	})

	it("appends messages to the current task", () => {
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task })
		const messages = [{ ts: 1, type: "say" as const, say: "text" as const, text: "hello", partial: false }]

		coordinator.appendMessages(messages)

		expect(task.messageStateHandler.getClineMessages()).toEqual(messages)
	})

	it("appends and emits messages in order", () => {
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task })
		const listener = vi.fn()
		const event = { type: "status", payload: { sessionId: "s1", status: "running" } }
		const messages = [{ ts: 1, type: "say" as const, say: "text" as const, text: "hello", partial: false }]

		coordinator.onSessionEvent(listener)
		// biome-ignore lint/suspicious/noExplicitAny: test-only event shape
		coordinator.appendAndEmit(messages, event as any)

		expect(task.messageStateHandler.getClineMessages()).toEqual(messages)
		expect(listener).toHaveBeenCalledWith(messages, event)
	})

	it("mints transcript ts from the shared minter so rows share one ordering space", () => {
		const minter = new MessageIdMinter(1_700_000_000_000, 1)
		const coordinator = new SdkMessageCoordinator({ getTask: () => undefined, getMinter: () => minter })

		const first = coordinator.nextTs()
		const second = coordinator.nextTs()

		expect(second).toBe(first + 1)
		// Well below the wall clock: a row minted from Date.now() would sort after
		// millions of not-yet-existing rows and jump to the end of the transcript.
		expect(first).toBeLessThan(Date.now() - 1_000)
	})

	it("falls back to the clock when no minter is wired", () => {
		const coordinator = new SdkMessageCoordinator({ getTask: () => undefined })
		expect(coordinator.nextTs()).toBeGreaterThan(1_600_000_000_000)
	})

	it("finalizes partial messages and marks the last open API request as cancelled", () => {
		const coordinator = new SdkMessageCoordinator({ getTask: () => undefined })
		const finalized = coordinator.finalizeMessagesForSave([
			{ ts: 1, type: "say", say: "api_req_started", text: JSON.stringify({ cost: 0.1 }), partial: true },
			{ ts: 2, type: "say", say: "text", text: "streaming", partial: true },
			{ ts: 3, type: "say", say: "api_req_started", text: JSON.stringify({}), partial: true },
		])

		expect(finalized[0].partial).toBeUndefined()
		expect(JSON.parse(finalized[0].text ?? "{}")).toEqual({ cost: 0.1 })
		expect(finalized[1].partial).toBeUndefined()
		expect(finalized[2].partial).toBeUndefined()
		expect(JSON.parse(finalized[2].text ?? "{}")).toEqual({ cancelReason: "user_cancelled" })
	})

	it("marks only the last of several open API requests as cancelled", () => {
		const coordinator = new SdkMessageCoordinator({ getTask: () => undefined })
		const finalized = coordinator.finalizeMessagesForSave([
			{ ts: 1, type: "say", say: "api_req_started", text: JSON.stringify({}) },
			{ ts: 2, type: "say", say: "text", text: "between" },
			{ ts: 3, type: "say", say: "api_req_started", text: JSON.stringify({}) },
			{ ts: 4, type: "say", say: "api_req_started", text: JSON.stringify({ cost: 0.2 }) },
			{ ts: 5, type: "say", say: "api_req_started", text: JSON.stringify({}) },
		])

		// Earlier request rows keep their text untouched; only the newest open one
		// is closed with a cancel reason.
		expect(JSON.parse(finalized[0].text ?? "{}")).toEqual({})
		expect(JSON.parse(finalized[2].text ?? "{}")).toEqual({})
		expect(JSON.parse(finalized[3].text ?? "{}")).toEqual({ cost: 0.2 })
		expect(JSON.parse(finalized[4].text ?? "{}")).toEqual({ cancelReason: "user_cancelled" })
	})

	it("stamps seq and epoch from the shared minter on append", () => {
		const minter = new MessageIdMinter()
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task, getMinter: () => minter })

		const a: ClineMessage = { ts: 1, type: "say" as const, say: "text" as const, text: "a", partial: true }
		const b: ClineMessage = { ts: 2, type: "say" as const, say: "text" as const, text: "b", partial: false }
		coordinator.appendMessages([a, b])

		// Both got the current epoch, and seq strictly increases in append order.
		expect(a.epoch).toBe(0)
		expect(b.epoch).toBe(0)
		expect(typeof a.seq).toBe("number")
		expect((b.seq ?? 0) > (a.seq ?? 0)).toBe(true)
	})

	it("gives an updated message a NEWER seq than its earlier copy (partial -> final)", () => {
		const minter = new MessageIdMinter()
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task, getMinter: () => minter })

		const partial: ClineMessage = { ts: 10, type: "say" as const, say: "text" as const, text: "Hel", partial: true }
		coordinator.appendMessages([partial])
		const partialSeq = partial.seq ?? 0

		// A new copy with the SAME ts (identity) passes through again on finalize.
		const final: ClineMessage = { ts: 10, type: "say" as const, say: "text" as const, text: "Hello", partial: false }
		coordinator.appendMessages([final])

		expect((final.seq ?? 0) > partialSeq).toBe(true)
	})

	it("reflects a bumped epoch on subsequent messages", () => {
		const minter = new MessageIdMinter()
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task, getMinter: () => minter })

		const before: ClineMessage = { ts: 1, type: "say" as const, say: "text" as const, text: "before", partial: false }
		coordinator.appendMessages([before])
		minter.bumpEpoch()
		const after: ClineMessage = { ts: 2, type: "say" as const, say: "text" as const, text: "after", partial: false }
		coordinator.appendMessages([after])

		expect(before.epoch).toBe(0)
		expect(after.epoch).toBe(1)
	})

	it("stamps a wall-clock createdAt that the row keeps across its updates", () => {
		const minter = new MessageIdMinter()
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task, getMinter: () => minter })

		const partial: ClineMessage = { ts: 10, type: "say" as const, say: "text" as const, text: "Hel", partial: true }
		coordinator.appendMessages([partial])
		const createdAt = partial.createdAt ?? 0
		// `ts` is an identity (a counter), never a clock: the wall clock is separate.
		expect(createdAt).toBeGreaterThan(1_600_000_000_000)
		expect(createdAt).not.toBe(partial.ts)

		// A later copy of the same row (partial -> final) keeps the stamp the host
		// already knows, and an explicit one from the caller wins over the memory.
		const final: ClineMessage = {
			ts: 10,
			type: "say" as const,
			say: "text" as const,
			text: "Hello",
			partial: false,
			createdAt: createdAt + 5_000,
		}
		coordinator.appendMessages([final])
		expect(final.createdAt).toBe(createdAt + 5_000)

		// The same identity without a stamp re-uses what the row carries now, so
		// alternating copies can never flip-flop between two different clocks.
		const copy: ClineMessage = { ts: 10, type: "say" as const, say: "text" as const, text: "Hello", partial: false }
		coordinator.appendMessages([copy])
		expect(copy.createdAt).toBe(createdAt + 5_000)
	})

	it("keeps the SDK message clock on rehydrated history rows and invents none", () => {
		const minter = new MessageIdMinter()
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task, getMinter: () => minter })

		// sdkMessagesToClineMessages attributes each row to the `ts` the SDK persisted on the
		// message that produced it; replaceMessages must keep that clock.
		const timed: ClineMessage = {
			ts: 7,
			type: "say" as const,
			say: "text" as const,
			text: "old",
			partial: false,
			createdAt: 1_700_000_000_000,
		}
		// A row from a session written before the SDK stamped `ts` has no clock at all.
		const untimed: ClineMessage = { ts: 8, type: "say" as const, say: "text" as const, text: "older", partial: false }
		coordinator.replaceMessages([timed, untimed])

		// Stamped for ordering, and the untimed row gets no invented wall clock: a client
		// shows no time rather than "just now" for a conversation from days ago.
		expect(typeof timed.seq).toBe("number")
		expect(timed.createdAt).toBe(1_700_000_000_000)
		expect(typeof untimed.seq).toBe("number")
		expect(untimed.createdAt).toBeUndefined()
	})

	it("leaves messages unstamped when no minter is wired (classic/legacy)", () => {
		const task = createTaskProxy("session-123", vi.fn(), vi.fn())
		const coordinator = new SdkMessageCoordinator({ getTask: () => task })
		const m: ClineMessage = { ts: 1, type: "say" as const, say: "text" as const, text: "x", partial: false }
		coordinator.appendMessages([m])
		expect(m.seq).toBeUndefined()
		expect(m.epoch).toBeUndefined()
	})
})
