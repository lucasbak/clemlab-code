import type { AgentSnapshot } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	state: {
		agents: undefined as AgentSnapshot[] | undefined,
		subagentRuns: undefined as Array<Record<string, unknown>> | undefined,
	},
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => mocks.state,
}))

import { AgentsChip } from "../AgentsChip"

function agent(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
	return {
		id: "agent-main",
		role: "main",
		status: "running",
		startedAt: 1,
		iterations: 1,
		toolCalls: 0,
		inputTokens: 0,
		outputTokens: 0,
		cost: 0,
		...overrides,
	}
}

describe("AgentsChip", () => {
	beforeEach(() => {
		mocks.state.agents = undefined
		mocks.state.subagentRuns = undefined
	})

	it("shows the conversation's own agent while it runs", () => {
		mocks.state.agents = [agent({ subject: "Fix the build", modelId: "opus-5.6" })]

		render(<AgentsChip />)

		expect(screen.getByTestId("agents-chip")).toHaveTextContent("1 agent")
	})

	it("counts subagents alongside the main agent and lists them when opened", () => {
		mocks.state.agents = [
			agent(),
			agent({ id: "agent-child", parentId: "agent-main", role: "researcher", status: "completed", modelId: "haiku" }),
		]

		render(<AgentsChip />)
		expect(screen.getByTestId("agents-chip")).toHaveTextContent("2 agents")

		fireEvent.click(screen.getByTestId("agents-chip"))

		const panel = screen.getByTestId("agents-chip-panel")
		expect(panel).toHaveTextContent("Agent")
		expect(panel).toHaveTextContent("researcher")
		expect(panel).toHaveTextContent("haiku")
	})

	it("stays hidden when nothing has run", () => {
		render(<AgentsChip />)

		expect(screen.queryByTestId("agents-chip")).toBeNull()
	})

	it("stays hidden once every agent finished and no subagent run is listed", () => {
		mocks.state.agents = [agent({ status: "completed" })]

		render(<AgentsChip />)

		expect(screen.queryByTestId("agents-chip")).toBeNull()
	})
})
