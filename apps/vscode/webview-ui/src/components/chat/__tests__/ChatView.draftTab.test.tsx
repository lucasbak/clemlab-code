import type { ClineMessage, OpenTaskTab } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

// --- Mocks -------------------------------------------------------------------
// gRPC clients: record which RPC the tab bar and the send path chose.
const newTask = vi.fn().mockResolvedValue(undefined)
const focusTask = vi.fn().mockResolvedValue(undefined)
const closeTask = vi.fn().mockResolvedValue(undefined)
const askResponse = vi.fn().mockResolvedValue(undefined)
const clearTask = vi.fn().mockResolvedValue(undefined)

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: { openFile: vi.fn(), selectFiles: vi.fn().mockResolvedValue({ paths: [] }) },
	SlashServiceClient: { condense: vi.fn(), reportBug: vi.fn() },
	TaskServiceClient: {
		newTask: (req: unknown) => newTask(req),
		focusTask: (req: unknown) => focusTask(req),
		closeTask: (req: unknown) => closeTask(req),
		askResponse: (req: unknown) => askResponse(req),
		clearTask: (req: unknown) => clearTask(req),
		cancelTask: vi.fn().mockResolvedValue(undefined),
		cancelBackgroundCommand: vi.fn().mockResolvedValue(undefined),
		editMessageAndRegenerate: vi.fn().mockResolvedValue(undefined),
	},
	UiServiceClient: {
		copyToClipboard: vi.fn().mockResolvedValue(undefined),
		subscribeToAddToInput: vi.fn(() => () => {}),
		subscribeToShowWebview: vi.fn(() => () => {}),
		trackIntent: vi.fn().mockResolvedValue(undefined),
	},
}))

// Proto request factories just echo their input so we can assert on it.
vi.mock("@shared/proto/cline/task", () => ({
	AskResponseRequest: { create: (x: unknown) => x },
	NewTaskRequest: { create: (x: unknown) => x },
}))
vi.mock("@shared/proto/cline/ui", () => ({ IntentEvent: { create: (x: unknown) => x } }))
vi.mock("@shared/proto/cline/common", () => ({
	BooleanRequest: { create: (x: unknown) => x },
	EmptyRequest: { create: (x: unknown) => x },
	StringRequest: { create: (x: unknown) => x },
}))

const mockMessages: ClineMessage[] = [
	{ ts: 1, type: "say", say: "task", text: "Fix the login bug" },
	{ ts: 2, type: "say", say: "text", text: "Looking at it." },
]

// The host's state: two open tabs, the first one focused, and a transcript.
let mockOpenTasks: OpenTaskTab[] = []
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		checkpointRestoreInput: undefined,
		clineMessages: mockMessages,
		cloudSessionsEnabled: false,
		cloudTaskTarget: undefined,
		currentCloudTask: undefined,
		hooksEnabled: false,
		mode: "act",
		openTasks: mockOpenTasks,
		queuedPrompts: [],
		taskHistory: [],
		telemetrySetting: "unset",
		turnState: undefined,
		userInfo: undefined,
		version: "0.0.0-test",
	}),
}))
vi.mock("@/context/PlatformContext", () => ({ useShowNavbar: () => false }))
vi.mock("@/hooks/useNormalizedApiConfiguration", () => ({
	useNormalizedApiConfiguration: () => ({ selectedModelInfo: {} }),
}))

// Heavy children that need a browser, a store or a real socket: the draft-tab
// wiring lives in ChatView itself, so these only need to say they rendered.
vi.mock("../chat-view/components/layout/MessagesArea", () => ({
	MessagesArea: () => <div data-testid="messages-area" />,
}))
vi.mock("../chat-view/components/layout/TaskSection", () => ({
	TaskSection: () => <div data-testid="task-section" />,
}))
vi.mock("../chat-view/components/layout/WelcomeSection", () => ({ WelcomeSection: () => <div data-testid="welcome" /> }))
vi.mock("../chat-view/components/layout/ActionButtons", () => ({ ActionButtons: () => null }))
vi.mock("../chat-view/components/layout/QueuedPrompts", () => ({ QueuedPrompts: () => null }))
vi.mock("../chat-view/components/layout/InputSection", () => ({
	InputSection: (props: {
		messageHandlers: { handleSendMessage: (text: string, images: string[], files: string[]) => void }
		newTaskDraft?: boolean
		placeholderText: string
	}) => (
		<div>
			<span data-testid="composer-placeholder">{props.placeholderText}</span>
			<span data-testid="composer-draft">{String(props.newTaskDraft)}</span>
			<button
				data-testid="composer-send"
				onClick={() => props.messageHandlers.handleSendMessage("a fresh prompt", [], [])}
				type="button">
				send
			</button>
		</div>
	),
}))
vi.mock("../../menu/Navbar", () => ({ Navbar: () => null }))
vi.mock("../../common/ClineProviderStageNotice", () => ({ default: () => null }))

import ChatView from "../ChatView"

const tabs = (focusedId: string): OpenTaskTab[] => [
	{ id: "tab-1", title: "Fix the login bug", status: "running", focused: focusedId === "tab-1", remote: true },
	{ id: "tab-2", title: "Write the release notes", status: "idle", focused: focusedId === "tab-2", remote: true },
]

function renderChatView() {
	return render(<ChatView hideAnnouncement={vi.fn()} isHidden={false} showAnnouncement={false} showHistoryView={vi.fn()} />)
}

describe("ChatView draft tab", () => {
	beforeEach(() => {
		newTask.mockClear()
		focusTask.mockClear()
		closeTask.mockClear()
		mockOpenTasks = tabs("tab-1")
	})

	it("drafts a new tab from the tab bar without touching the focused transcript", () => {
		renderChatView()

		expect(screen.getByTestId("messages-area")).toBeInTheDocument()
		expect(screen.getByTestId("composer-placeholder").textContent).toBe("Type a message...")
		expect(screen.getByTestId("composer-draft").textContent).toBe("false")

		fireEvent.click(screen.getByRole("button", { name: "New tab" }))

		// The focused tab's transcript is hidden and the composer switches to
		// drafting mode — nothing is sent until the first prompt lands.
		expect(screen.queryByTestId("messages-area")).toBeNull()
		expect(screen.getByTestId("composer-draft").textContent).toBe("true")
		expect(screen.getByTestId("composer-placeholder").textContent).toBe("Type your task here...")
		expect(screen.getByText("New task")).toBeInTheDocument()
		expect(newTask).not.toHaveBeenCalled()
	})

	it("sends the first draft prompt as a new tab so the focused session keeps running", () => {
		renderChatView()

		fireEvent.click(screen.getByRole("button", { name: "New tab" }))
		fireEvent.click(screen.getByTestId("composer-send"))

		expect(newTask).toHaveBeenCalledWith(expect.objectContaining({ text: "a fresh prompt", newTab: true }))
	})

	it("ends the draft when the host focuses another tab", () => {
		const view = renderChatView()

		fireEvent.click(screen.getByRole("button", { name: "New tab" }))
		expect(screen.queryByTestId("messages-area")).toBeNull()

		// The user switches tabs: the host answers focusTask with a new snapshot.
		fireEvent.click(screen.getByRole("tab", { name: /Write the release notes/ }))
		expect(focusTask).toHaveBeenCalledWith(expect.objectContaining({ value: "tab-2" }))

		mockOpenTasks = tabs("tab-2")
		view.rerender(<ChatView hideAnnouncement={vi.fn()} isHidden={false} showAnnouncement={false} showHistoryView={vi.fn()} />)

		expect(screen.getByTestId("messages-area")).toBeInTheDocument()
		expect(screen.getByTestId("composer-draft").textContent).toBe("false")
	})
})
