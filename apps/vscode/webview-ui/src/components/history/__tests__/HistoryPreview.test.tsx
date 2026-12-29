import type { HistoryItem } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const showTaskWithId = vi.fn().mockResolvedValue(undefined)
const postMessage = vi.fn()

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: { showTaskWithId: (req: unknown) => showTaskWithId(req) },
}))
vi.mock("@/config/platform.config", () => ({
	PLATFORM_CONFIG: { postMessage: (message: unknown) => postMessage(message) },
}))

let mockTaskHistory: HistoryItem[] = []
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ taskHistory: mockTaskHistory }),
}))

import HistoryPreview from "../HistoryPreview"

const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000

const session = (id: string, task: string, minutes: number): HistoryItem => ({
	id,
	ts: minutesAgo(minutes),
	task,
	tokensIn: 0,
	tokensOut: 0,
	totalCost: 0,
})

describe("HistoryPreview", () => {
	beforeEach(() => {
		showTaskWithId.mockClear()
		postMessage.mockClear()
		mockTaskHistory = []
	})

	it("lists the newest sessions with their age, newest first, capped at four", () => {
		mockTaskHistory = [
			session("a", "Fix the login bug", 48),
			session("b", "Ship the transcript redesign", 60 * 24),
			session("c", "Audit the release pipeline", 60 * 24 * 19),
			session("d", "Tidy the command rows", 2),
			session("e", "Never shown", 5),
		]
		render(<HistoryPreview showHistoryView={vi.fn()} />)

		expect(screen.getByRole("heading", { name: "Recent sessions" })).toBeTruthy()
		const rows = screen.getAllByRole("button", { name: /Fix the login bug|Ship|Audit|Tidy|Never/ })
		expect(rows).toHaveLength(4)
		expect(rows[0].textContent).toContain("Fix the login bug")
		expect(rows[0].textContent).toContain("48m")
		expect(rows[1].textContent).toContain("1d")
		expect(rows[2].textContent).toContain("19d")
		expect(screen.queryByText("Never shown")).toBeNull()
	})

	it("opens the session that was clicked", () => {
		mockTaskHistory = [session("a", "Fix the login bug", 10)]
		render(<HistoryPreview showHistoryView={vi.fn()} />)

		fireEvent.click(screen.getByRole("button", { name: /Fix the login bug/ }))

		expect(showTaskWithId).toHaveBeenCalledWith(expect.objectContaining({ value: "a" }))
	})

	it("asks the host to open a session in its own editor tab without touching the sidebar's", () => {
		mockTaskHistory = [session("a", "Fix the login bug", 10)]
		render(<HistoryPreview showHistoryView={vi.fn()} />)

		fireEvent.click(screen.getByRole("button", { name: "Open in new tab" }))

		expect(postMessage).toHaveBeenCalledWith({
			type: "host_command",
			command: "clemlab-code.openConversationInEditorTab",
			taskId: "a",
		})
		expect(showTaskWithId).not.toHaveBeenCalled()
	})

	it("opens the full history from View all and hides itself with no sessions", () => {
		const showHistoryView = vi.fn()
		mockTaskHistory = [session("a", "Fix the login bug", 10)]
		const { unmount } = render(<HistoryPreview showHistoryView={showHistoryView} />)

		fireEvent.click(screen.getByRole("button", { name: "View all history" }))
		expect(showHistoryView).toHaveBeenCalledTimes(1)

		unmount()
		mockTaskHistory = []
		const empty = render(<HistoryPreview showHistoryView={showHistoryView} />)
		expect(empty.container).toBeEmptyDOMElement()
	})
})
