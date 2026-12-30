import { afterEach, describe, expect, it } from "bun:test"
import type { PlatformNotifyEvent } from "../notify"
import { sendPlatformNotify, setPlatformNotify } from "../notify"

describe("platform notify hook (P2b, ADR-0039)", () => {
	afterEach(() => setPlatformNotify(undefined))

	it("sends nothing when no platform tunnel is registered (local mode, or signed out)", () => {
		expect(sendPlatformNotify({ kind: "done", title: "Task finished", body: "All 806 tests pass", tag: "task-7" })).toBe(
			false,
		)
	})

	it("forwards the notification down the tunnel and reports the tunnel's answer", () => {
		const sent: PlatformNotifyEvent[] = []
		let online = true
		setPlatformNotify((event) => {
			sent.push(event)
			return online
		})
		expect(sendPlatformNotify({ kind: "needs_input", title: "Approval needed", body: "Run pytest", tag: "task-7" })).toBe(
			true,
		)
		// the hook takes the event, not the frame: the tunnel adds `type: "notify"` (see tunnel.test.ts)
		expect(sent).toEqual([{ kind: "needs_input", title: "Approval needed", body: "Run pytest", tag: "task-7" }])

		online = false // tunnel dropped: the notifier must still not throw
		expect(sendPlatformNotify({ kind: "completed", title: "t", body: "b" })).toBe(false)
		expect(sent).toHaveLength(2)
	})

	it("unregisters so a disposed tunnel stops receiving notifications", () => {
		let count = 0
		setPlatformNotify(() => {
			count++
			return true
		})
		expect(sendPlatformNotify({ kind: "completed", title: "t", body: "b" })).toBe(true)
		setPlatformNotify(undefined)
		expect(sendPlatformNotify({ kind: "completed", title: "t", body: "b" })).toBe(false)
		expect(count).toBe(1)
	})
})
