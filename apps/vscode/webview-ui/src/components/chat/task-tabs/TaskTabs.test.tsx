import type { OpenTaskTab } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import type React from "react"
import { describe, expect, it, vi } from "vitest"
import { TaskTabs } from "./TaskTabs"

const tabs: OpenTaskTab[] = [
	{ id: "tab-1", title: "Fix the login bug", status: "running", focused: false, remote: false },
	{ id: "tab-2", title: "Write the release notes", status: "needs-input", focused: true, remote: true },
	{ id: "tab-3", title: "Refactor compaction", status: "idle", focused: false, remote: false },
]

function renderTabs(overrides: Partial<React.ComponentProps<typeof TaskTabs>> = {}) {
	const handlers = {
		onFocus: vi.fn(),
		onClose: vi.fn(),
		onNewTab: vi.fn(),
	}
	render(<TaskTabs tabs={tabs} {...handlers} {...overrides} />)
	return handlers
}

describe("TaskTabs", () => {
	it("keeps the strip and its plus button on screen when no task is open", () => {
		const handlers = {
			onFocus: vi.fn(),
			onClose: vi.fn(),
			onNewTab: vi.fn(),
		}
		render(<TaskTabs tabs={[]} {...handlers} />)

		// The welcome screen has no session yet, so the strip is the only place
		// to open a second conversation — it must not collapse to nothing.
		expect(screen.queryAllByRole("tab")).toHaveLength(0)
		expect(screen.getByRole("tablist", { name: "Open tasks" })).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "New tab" }))
		expect(handlers.onNewTab).toHaveBeenCalledTimes(1)
	})

	it("marks the focused tab as selected and shows each tab's status", () => {
		renderTabs()

		const selected = screen.getByRole("tab", { name: /Write the release notes/ })
		expect(selected.getAttribute("aria-selected")).toBe("true")
		expect(selected.textContent).toContain("Needs input")
		expect(screen.getByRole("tab", { name: /Fix the login bug/ }).getAttribute("aria-selected")).toBe("false")
		expect(screen.getByRole("tab", { name: /Fix the login bug/ }).textContent).toContain("Running")
		expect(screen.getByRole("tab", { name: /Refactor compaction/ }).textContent).toContain("Idle")
	})

	it("focuses another tab without re-focusing the tab that is already focused", () => {
		const handlers = renderTabs()

		fireEvent.click(screen.getByRole("tab", { name: /Fix the login bug/ }))
		expect(handlers.onFocus).toHaveBeenCalledWith("tab-1")

		fireEvent.click(screen.getByRole("tab", { name: /Write the release notes/ }))
		expect(handlers.onFocus).toHaveBeenCalledTimes(1)
	})

	it("closes the tab whose close button was clicked, including the focused one", () => {
		const handlers = renderTabs()

		fireEvent.click(screen.getByRole("button", { name: "Close tab Fix the login bug" }))
		fireEvent.click(screen.getByRole("button", { name: "Close tab Write the release notes" }))

		expect(handlers.onClose.mock.calls).toEqual([["tab-1"], ["tab-2"]])
		expect(handlers.onFocus).not.toHaveBeenCalled()
	})

	it("opens a new tab from the plus button and labels the pending draft tab", () => {
		const handlers = renderTabs({ draftTabOpen: true })

		expect(screen.getByText("New task")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "New tab" }))

		expect(handlers.onNewTab).toHaveBeenCalledTimes(1)
	})

	it("marks only the tabs shared with remote devices", () => {
		renderTabs()

		// Each tab carries its own remote-control switch, so the bar shows which
		// conversations a paired device can see and drive.
		expect(screen.getAllByTestId("tab-remote-icon")).toHaveLength(1)
		expect(screen.getByRole("tab", { name: /Write the release notes/ }).textContent).toContain("shared with remote devices")
		expect(screen.getByRole("tab", { name: /Fix the login bug/ }).textContent).not.toContain("remote")
	})
})
