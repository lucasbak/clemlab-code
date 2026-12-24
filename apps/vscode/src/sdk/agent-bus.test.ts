import type { AgentEvent } from "@cline/shared"
import { describe, expect, it } from "vitest"
import { AgentBus, MAX_TRACKED_AGENTS } from "./agent-bus"

const MAIN = "agent-main"
const CHILD = "agent-child"

function event<T extends AgentEvent["type"]>(type: T, rest: Record<string, unknown>, agentId = MAIN): AgentEvent {
	return { type, agentId, ...rest } as AgentEvent
}

describe("AgentBus", () => {
	it("tracks the main agent from its first parentless event and seeds its identity", () => {
		const bus = new AgentBus({ now: () => 1000 })
		bus.seedMain({ subject: "Fix the build", modelId: "opus-5.6" })

		bus.observe(event("iteration_start", { iteration: 1 }))

		const [main] = bus.snapshots()
		expect(main).toMatchObject({
			id: MAIN,
			role: "main",
			subject: "Fix the build",
			modelId: "opus-5.6",
			status: "running",
			currentStep: "Thinking",
			iterations: 1,
			startedAt: 1000,
		})
		expect(bus.mainId).toBe(MAIN)
	})

	it("names a child agent from the resolver and falls back to subagent", () => {
		const bus = new AgentBus({ nameForAgent: (id) => (id === CHILD ? "researcher" : undefined) })

		bus.observe(event("iteration_start", { iteration: 1, parentAgentId: MAIN }, CHILD))
		bus.observe(event("iteration_start", { iteration: 1, parentAgentId: MAIN }, "agent-other"))

		const children = bus.snapshots().filter((agent) => agent.parentId === MAIN)
		expect(children.map((agent) => agent.role).sort()).toEqual(["researcher", "subagent"])
	})

	it("follows a tool call from start to finish", () => {
		const bus = new AgentBus({ now: () => 500 })
		bus.observe(event("iteration_start", { iteration: 1 }))
		bus.observe(
			event("content_start", {
				contentType: "tool",
				toolName: "run_commands",
				toolCallId: "call-1",
			}),
		)
		expect(bus.snapshots()[0]).toMatchObject({ currentTool: "run_commands", currentStep: "run_commands" })

		bus.observe(event("content_end", { contentType: "tool", toolName: "run_commands", toolCallId: "call-1" }))
		expect(bus.snapshots()[0]).toMatchObject({ currentTool: undefined, currentStep: "Thinking", toolCalls: 1 })
	})

	it("records usage totals and finishes on done", () => {
		const bus = new AgentBus({ now: () => 2000 })
		bus.observe(event("iteration_start", { iteration: 1 }))
		bus.observe(
			event("usage", { inputTokens: 10, outputTokens: 5, totalInputTokens: 120, totalOutputTokens: 40, totalCost: 0.25 }),
		)
		bus.observe(event("done", { reason: "stop", text: "All done", iterations: 3 }))

		const [main] = bus.snapshots()
		expect(main).toMatchObject({
			status: "completed",
			iterations: 3,
			inputTokens: 120,
			outputTokens: 40,
			cost: 0.25,
			endedAt: 2000,
			currentStep: undefined,
		})
	})

	it("fails the agent on a non-recoverable error and leaves recoverable ones running", () => {
		const bus = new AgentBus()
		bus.observe(event("iteration_start", { iteration: 1 }))
		bus.observe(event("error", { error: new Error("transient"), recoverable: true, iteration: 1 }))
		expect(bus.snapshots()[0].status).toBe("running")

		bus.observe(event("error", { error: new Error("provider rejected"), recoverable: false, iteration: 1 }))
		expect(bus.snapshots()[0]).toMatchObject({ status: "failed", error: "provider rejected" })
	})

	it("cancels every running agent and keeps the main agent first", () => {
		const bus = new AgentBus()
		bus.observe(event("iteration_start", { iteration: 1, parentAgentId: MAIN }, CHILD))
		bus.observe(event("iteration_start", { iteration: 1 }))

		const ids = bus.snapshots().map((agent) => agent.id)
		expect(ids).toEqual([MAIN, CHILD])

		bus.cancelRunning()
		expect(bus.snapshots().every((agent) => agent.status === "cancelled")).toBe(true)
	})

	it("evicts the oldest children past the tracked-agent bound", () => {
		const bus = new AgentBus()
		bus.observe(event("iteration_start", { iteration: 1 }))
		for (let i = 0; i < MAX_TRACKED_AGENTS + 5; i++) {
			bus.observe(event("iteration_start", { iteration: 1, parentAgentId: MAIN }, `child-${i}`))
		}

		const snapshots = bus.snapshots()
		expect(snapshots).toHaveLength(MAX_TRACKED_AGENTS)
		expect(snapshots[0].id).toBe(MAIN)
	})
})
