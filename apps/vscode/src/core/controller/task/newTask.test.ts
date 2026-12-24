import { NewTaskRequest } from "@shared/proto/cline/task"
import { describe, expect, it, vi } from "vitest"
import type { Controller } from ".."
import { newTask } from "./newTask"

function makeController() {
	const initTask = vi.fn().mockResolvedValue("task-1")
	const controller = {
		initTask,
		stateManager: { getGlobalSettingsKey: () => ({ actions: {} }) },
	} as unknown as Controller
	return { controller, initTask }
}

describe("newTask", () => {
	it("starts locally", async () => {
		const { controller, initTask } = makeController()

		await newTask(controller, NewTaskRequest.create({ text: "hello" }))

		expect(initTask).toHaveBeenCalledWith("hello", [], [], undefined, expect.any(Object), {
			newTab: false,
		})
	})

	it("opens the task in a new tab when asked, leaving the focused session running", async () => {
		const { controller, initTask } = makeController()

		await newTask(controller, NewTaskRequest.create({ text: "hello", newTab: true }))

		expect(initTask).toHaveBeenCalledWith("hello", [], [], undefined, expect.any(Object), {
			newTab: true,
		})
	})
})
