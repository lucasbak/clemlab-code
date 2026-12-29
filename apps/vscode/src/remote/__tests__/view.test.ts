import { describe, expect, it } from "bun:test"
import { isRemoteViewId, remoteViewId } from "../view"

describe("remote device views", () => {
	it("gives each paired device a stable view id of its own", () => {
		expect(remoteViewId("device-1")).toBe("remote:device-1")
		expect(remoteViewId("device-1")).toBe(remoteViewId("device-1"))
		expect(remoteViewId("device-1")).not.toBe(remoteViewId("device-2"))
	})

	it("recognises a device view and nothing else", () => {
		expect(isRemoteViewId(remoteViewId("device-1"))).toBe(true)
		// A webview window's own view id and the default view are not device views.
		expect(isRemoteViewId("6f1c0f0e-1a2b-4c3d-9e8f-0a1b2c3d4e5f")).toBe(false)
		expect(isRemoteViewId(undefined)).toBe(false)
		expect(isRemoteViewId("")).toBe(false)
	})
})
