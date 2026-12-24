import type { AgentSnapshot } from "@shared/ExtensionMessage"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ state: { agents: undefined as AgentSnapshot[] | undefined } }))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => mocks.state,
}))

import { AgentStatusLine, formatElapsed, pickActiveAgent, statusLabel } from "./AgentStatusLine"

function agent(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
	return {
		id: "agent-main",
		role: "main",
		status: "running",
		startedAt: 1000,
		iterations: 1,
		toolCalls: 0,
		inputTokens: 0,
		outputTokens: 0,
		cost: 0,
		...overrides,
	}
}

describe("formatElapsed", () => {
	it("shows seconds under a minute, then minutes and seconds, then hours", () => {
		expect(formatElapsed(0)).toBe("0s")
		expect(formatElapsed(45_000)).toBe("45s")
		expect(formatElapsed(265_000)).toBe("4m 25s")
		expect(formatElapsed(3_720_000)).toBe("1h 02m")
		expect(formatElapsed(-5)).toBe("0s")
	})
})

describe("pickActiveAgent", () => {
	it("prefers a running agent, and the main agent over its subagents", () => {
		const main = agent({ status: "completed", startedAt: 1 })
		const child = agent({ id: "agent-child", parentId: "agent-main", startedAt: 2 })
		const running = agent({ id: "agent-other", status: "running", startedAt: 3 })

		expect(pickActiveAgent([main, child, running])?.id).toBe("agent-other")
		expect(pickActiveAgent([child, { ...main, status: "running" }])?.id).toBe("agent-main")
		expect(pickActiveAgent([])).toBeUndefined()
		expect(pickActiveAgent(undefined)).toBeUndefined()
	})
})

describe("statusLabel", () => {
	it("names the step in flight and falls back to Brewing between steps", () => {
		expect(statusLabel(undefined)).toBe("Brewing")
		expect(statusLabel(agent({ currentStep: "Thinking" }))).toBe("Brewing")
		expect(statusLabel(agent({ currentStep: "run_commands" }))).toBe("Running a command")
		expect(statusLabel(agent({ currentStep: "custom_tool" }))).toBe("custom_tool")
	})
})

describe("AgentStatusLine", () => {
	it("renders the current step and how long the agent has been running", () => {
		mocks.state.agents = [agent({ currentStep: "run_commands", startedAt: 1000 })]

		render(<AgentStatusLine now={() => 266_000} />)

		expect(screen.getByTestId("agent-status")).toHaveTextContent("Running a command…")
		expect(screen.getByText("4m 25s")).toBeInTheDocument()
	})

	it("renders the neutral label when no agent has reported yet", () => {
		mocks.state.agents = undefined

		render(<AgentStatusLine now={() => 1000} />)

		expect(screen.getByTestId("agent-status")).toHaveTextContent("Brewing…")
	})
})
