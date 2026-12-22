import { SetTaskRemoteControlRequest } from "@shared/proto/cline/task"
import { describe, expect, it, vi } from "vitest"
import type { Controller } from ".."
import { setTaskRemoteControl } from "./setTaskRemoteControl"

function makeController() {
	const setRemoteControlEnabled = vi.fn().mockResolvedValue(true)
	const controller = { setRemoteControlEnabled } as unknown as Controller
	return { controller, setRemoteControlEnabled }
}

describe("setTaskRemoteControl", () => {
	it("turns the named conversation's switch on and off", async () => {
		const { controller, setRemoteControlEnabled } = makeController()

		await setTaskRemoteControl(controller, SetTaskRemoteControlRequest.create({ taskId: "tab-2", enabled: true }))

		expect(setRemoteControlEnabled).toHaveBeenCalledWith("tab-2", true)
	})

	it("targets the focused conversation when no task id is given", async () => {
		const { controller, setRemoteControlEnabled } = makeController()

		await setTaskRemoteControl(controller, SetTaskRemoteControlRequest.create({ enabled: false }))

		expect(setRemoteControlEnabled).toHaveBeenCalledWith(undefined, false)
	})

	it("propagates an arming failure so the switch stays off", async () => {
		const { controller, setRemoteControlEnabled } = makeController()
		setRemoteControlEnabled.mockRejectedValue(new Error("Remote control could not be armed: port in use"))

		await expect(
			setTaskRemoteControl(controller, SetTaskRemoteControlRequest.create({ taskId: "tab-1", enabled: true })),
		).rejects.toThrow("port in use")
	})
})
