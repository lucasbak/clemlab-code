import { afterEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../index"

vi.mock("../grpc-handler", () => ({
	getRequestRegistry: () => ({ registerRequest: vi.fn(), cancelRequest: vi.fn(() => true) }),
}))

import { PARTIAL_MESSAGE_COALESCE_MS } from "./partial-message-coalescer"
import {
	resetPartialMessageSubscriptionsForTests,
	sendPartialMessageEvent,
	subscribeToPartialMessage,
} from "./subscribeToPartialMessage"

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
		vi.useRealTimers()
		resetPartialMessageSubscriptionsForTests()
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

describe("subscribeToPartialMessage coalescing", () => {
	afterEach(() => {
		vi.useRealTimers()
		resetPartialMessageSubscriptionsForTests()
		vi.restoreAllMocks()
	})

	/** A subscriber that records the text of every frame it was handed. */
	function recordTexts() {
		const texts: string[] = []
		const stream = vi.fn(async (message: unknown) => {
			texts.push((message as { text?: string }).text ?? "")
		})
		return { stream, texts }
	}

	it("collapses a burst of deltas for one row into one trailing frame", async () => {
		vi.useFakeTimers()
		const controller = createController({})
		const { stream, texts } = recordTexts()
		controller.subscribeAs(undefined, stream)

		for (const text of ["H", "He", "Hel", "Hello"]) {
			await sendPartialMessageEvent({ ts: 7, say: "text", text, partial: true } as any, "task-a")
		}

		// Nothing goes out mid-window: the deltas keep replacing each other.
		expect(stream).not.toHaveBeenCalled()

		vi.advanceTimersByTime(PARTIAL_MESSAGE_COALESCE_MS)

		expect(stream).toHaveBeenCalledTimes(1)
		expect(texts).toEqual(["Hello"])
	})

	it("throttles rather than debounces: a stream that never pauses still reaches the view", async () => {
		vi.useFakeTimers()
		const controller = createController({})
		const { stream, texts } = recordTexts()
		controller.subscribeAs(undefined, stream)

		// A delta every 10ms for 100ms — the window must close even though deltas
		// keep arriving, or the row would sit frozen for the whole turn.
		for (let i = 0; i < 10; i++) {
			await sendPartialMessageEvent({ ts: 7, say: "text", text: "x".repeat(i + 1), partial: true } as any, "task-a")
			vi.advanceTimersByTime(10)
		}

		expect(stream.mock.calls.length).toBeGreaterThanOrEqual(2)
		expect(texts[texts.length - 1]).toBe("x".repeat(10))
	})

	it("delivers a finalized row immediately and drops its pending snapshot", async () => {
		vi.useFakeTimers()
		const controller = createController({})
		const { stream, texts } = recordTexts()
		controller.subscribeAs(undefined, stream)

		await sendPartialMessageEvent({ ts: 7, say: "text", text: "Hel", partial: true } as any, "task-a")
		await sendPartialMessageEvent({ ts: 7, say: "text", text: "Hello", partial: false } as any, "task-a")

		expect(texts).toEqual(["Hello"])

		// The window closes with nothing left to send: the final superseded the
		// pending partial instead of following it.
		vi.advanceTimersByTime(PARTIAL_MESSAGE_COALESCE_MS)
		expect(texts).toEqual(["Hello"])
	})

	it("keeps another row's pending snapshot and flushes it ahead of a final row", async () => {
		vi.useFakeTimers()
		const controller = createController({})
		const { stream, texts } = recordTexts()
		controller.subscribeAs(undefined, stream)

		await sendPartialMessageEvent({ ts: 7, say: "text", text: "row-7", partial: true } as any, "task-a")
		await sendPartialMessageEvent({ ts: 8, say: "text", text: "row-8", partial: false } as any, "task-a")

		expect(texts).toEqual(["row-7", "row-8"])
		expect(stream).toHaveBeenCalledTimes(2)
	})

	it("drops a snapshot whose conversation the panel switched away from inside the window", async () => {
		vi.useFakeTimers()
		const viewTaskIds: Record<string, string | undefined> = { "panel-1": "task-b" }
		const controller = createController(viewTaskIds)
		const { stream } = recordTexts()
		controller.subscribeAs("panel-1", stream)

		await sendPartialMessageEvent({ ts: 9, say: "text", text: "task-b row", partial: true } as any, "task-b")
		// The panel moved to another conversation before the window closed.
		viewTaskIds["panel-1"] = "task-c"
		vi.advanceTimersByTime(PARTIAL_MESSAGE_COALESCE_MS)

		expect(stream).not.toHaveBeenCalled()
	})
})
