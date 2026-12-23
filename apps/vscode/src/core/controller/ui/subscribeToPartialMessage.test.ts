import { afterEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../index"

vi.mock("../grpc-handler", () => ({
	getRequestRegistry: () => ({ registerRequest: vi.fn(), cancelRequest: vi.fn(() => true) }),
}))

import { sendPartialMessageEvent, subscribeToPartialMessage } from "./subscribeToPartialMessage"

/** A controller whose `runInView` binds a view's conversation for the callback. */
function createController(viewTaskIds: Record<string, string | undefined>) {
	let currentView: string | undefined
	const controller = {
		currentViewId: () => currentView,
		get task() {
			return currentView && viewTaskIds[currentView] ? { taskId: viewTaskIds[currentView] } : undefined
		},
		runInView: (viewId: string | undefined, fn: () => unknown) => {
			const previous = currentView
			currentView = viewId
			try {
				return fn()
			} finally {
				currentView = previous
			}
		},
		subscribeAs: (viewId: string | undefined, stream: (message: unknown) => Promise<void>) => {
			currentView = viewId
			void subscribeToPartialMessage(controller as unknown as Controller, {} as any, stream as any)
			currentView = undefined
		},
	}
	return controller
}

describe("subscribeToPartialMessage view scoping", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("delivers a conversation's partials only to the view showing that conversation", async () => {
		const controller = createController({ "panel-1": "task-b" })
		const sidebar = vi.fn(async () => {})
		const panel = vi.fn(async () => {})
		controller.subscribeAs(undefined, sidebar)
		controller.subscribeAs("panel-1", panel)

		await sendPartialMessageEvent({ ts: 1, say: "text" } as any, "task-a")

		// The default view (the sidebar) keeps receiving every conversation's rows and
		// fences the ones it left by epoch; the panel only gets its own conversation.
		expect(sidebar).toHaveBeenCalledTimes(1)
		expect(panel).not.toHaveBeenCalled()

		await sendPartialMessageEvent({ ts: 2, say: "text" } as any, "task-b")
		expect(sidebar).toHaveBeenCalledTimes(2)
		expect(panel).toHaveBeenCalledTimes(1)
	})

	it("does not feed an untagged partial to a view-bound subscriber", async () => {
		const controller = createController({ "panel-1": "task-b" })
		const panel = vi.fn(async () => {})
		controller.subscribeAs("panel-1", panel)

		await sendPartialMessageEvent({ ts: 3, say: "text" } as any)

		expect(panel).not.toHaveBeenCalled()
	})
})
