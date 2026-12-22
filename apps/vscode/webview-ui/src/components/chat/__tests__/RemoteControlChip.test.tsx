import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

interface RemoteState {
	armed: boolean
	port: number
	connectedDevices: number
}

interface TabState {
	id: string
	title: string
	status: "running" | "needs-input" | "idle"
	focused: boolean
	remote: boolean
}

const mocks = vi.hoisted(() => ({
	postMessage: vi.fn(),
	setTaskRemoteControl: vi.fn(),
	state: {
		remoteControl: undefined as RemoteState | undefined,
		openTasks: undefined as TabState[] | undefined,
	},
}))

vi.mock("@/config/platform.config", () => ({
	PLATFORM_CONFIG: { postMessage: mocks.postMessage },
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => mocks.state,
}))
vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: { setTaskRemoteControl: mocks.setTaskRemoteControl },
}))

import { RemoteControlChip } from "../RemoteControlChip"

function sharedTab(overrides: Partial<TabState> = {}): TabState {
	return { id: "tab-1", title: "Fix the bug", status: "idle", focused: true, remote: false, ...overrides }
}

describe("RemoteControlChip", () => {
	beforeEach(() => {
		mocks.postMessage.mockReset()
		mocks.setTaskRemoteControl.mockReset()
		mocks.setTaskRemoteControl.mockResolvedValue({})
		mocks.state.remoteControl = { armed: false, port: 8899, connectedDevices: 0 }
		mocks.state.openTasks = [sharedTab()]
	})

	it("is disabled until a conversation is open", () => {
		mocks.state.openTasks = []
		render(<RemoteControlChip />)

		expect(screen.getByTestId("remote-control-chip")).toBeDisabled()
		expect(screen.queryByTestId("remote-control-pair")).toBeNull()
	})

	it("turns this conversation's switch on and off through the host", async () => {
		const { rerender } = render(<RemoteControlChip />)

		fireEvent.click(screen.getByTestId("remote-control-chip"))

		await waitFor(() => expect(mocks.setTaskRemoteControl).toHaveBeenCalledTimes(1))
		expect(mocks.setTaskRemoteControl.mock.calls[0][0]).toMatchObject({ taskId: "tab-1", enabled: true })

		mocks.state.openTasks = [sharedTab({ remote: true })]
		mocks.state.remoteControl = { armed: true, port: 8899, connectedDevices: 0 }
		rerender(<RemoteControlChip />)
		expect(screen.getByTestId("remote-control-chip")).toHaveTextContent("Remote :8899")

		fireEvent.click(screen.getByTestId("remote-control-chip"))
		await waitFor(() => expect(mocks.setTaskRemoteControl).toHaveBeenCalledTimes(2))
		expect(mocks.setTaskRemoteControl.mock.calls[1][0]).toMatchObject({ taskId: "tab-1", enabled: false })
	})

	it("shows the device count once a phone is attached to the shared conversation", () => {
		mocks.state.openTasks = [sharedTab({ remote: true })]
		mocks.state.remoteControl = { armed: true, port: 8899, connectedDevices: 2 }
		render(<RemoteControlChip />)

		expect(screen.getByTestId("remote-control-chip")).toHaveTextContent("Remote · 2")
	})

	it("opens the pairing panel from the pair button only while the conversation is shared", () => {
		mocks.state.openTasks = [sharedTab({ remote: true })]
		mocks.state.remoteControl = { armed: true, port: 8899, connectedDevices: 0 }
		render(<RemoteControlChip />)

		fireEvent.click(screen.getByTestId("remote-control-pair"))

		expect(mocks.postMessage).toHaveBeenCalledWith({
			type: "host_command",
			command: "clemlab-code.remote.pair",
		})
		expect(mocks.setTaskRemoteControl).not.toHaveBeenCalled()
	})

	it("keeps the switch off and explains why when the bridge cannot be armed", async () => {
		mocks.setTaskRemoteControl.mockRejectedValue(new Error("Remote control could not be armed: port 8899 in use"))
		render(<RemoteControlChip />)

		fireEvent.click(screen.getByTestId("remote-control-chip"))

		await waitFor(() => expect(screen.getByTestId("remote-control-chip").getAttribute("title")).toContain("port 8899 in use"))
		expect(screen.getByTestId("remote-control-chip")).toHaveTextContent("Remote")
		expect(screen.getByTestId("remote-control-chip").getAttribute("aria-pressed")).toBe("false")
	})
})
