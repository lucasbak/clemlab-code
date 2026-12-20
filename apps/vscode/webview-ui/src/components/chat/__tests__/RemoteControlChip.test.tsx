import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

interface RemoteState {
	armed: boolean
	port: number
	connectedDevices: number
}

const mocks = vi.hoisted(() => ({
	postMessage: vi.fn(),
	state: { remoteControl: undefined as RemoteState | undefined },
}))

vi.mock("@/config/platform.config", () => ({
	PLATFORM_CONFIG: { postMessage: mocks.postMessage },
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => mocks.state,
}))

import { RemoteControlChip } from "../RemoteControlChip"

describe("RemoteControlChip", () => {
	it("opens the pairing panel in the host when clicked", () => {
		mocks.state.remoteControl = { armed: false, port: 8899, connectedDevices: 0 }
		render(<RemoteControlChip />)

		fireEvent.click(screen.getByTestId("remote-control-chip"))

		expect(mocks.postMessage).toHaveBeenCalledWith({
			type: "host_command",
			command: "clemlab-code.remote.pair",
		})
	})

	it("shows the port while armed and the device count once a phone is attached", () => {
		mocks.state.remoteControl = { armed: true, port: 8899, connectedDevices: 0 }
		const { rerender } = render(<RemoteControlChip />)
		expect(screen.getByTestId("remote-control-chip")).toHaveTextContent("Remote :8899")

		mocks.state.remoteControl = { armed: true, port: 8899, connectedDevices: 2 }
		rerender(<RemoteControlChip />)
		expect(screen.getByTestId("remote-control-chip")).toHaveTextContent("Remote · 2")
	})
})
