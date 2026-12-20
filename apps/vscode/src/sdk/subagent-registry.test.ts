import type { AgentEvent } from "@cline/shared"
import { describe, expect, it } from "vitest"
import { agentNameFromToolName, MAX_SUBAGENT_RUNS, SubagentRegistry } from "./subagent-registry"

function childEvent(event: Record<string, unknown> & { type: AgentEvent["type"] }): AgentEvent {
	return { agentId: "sub-1", conversationId: "conv-1", parentAgentId: "root", ...event } as AgentEvent
}

describe("agentNameFromToolName", () => {
	it("maps spawn_agent to subagent and configured agents to their name", () => {
		expect(agentNameFromToolName("spawn_agent")).toBe("subagent")
		expect(agentNameFromToolName("subagent_quick")).toBe("quick")
		expect(agentNameFromToolName("subagent_reviewer_ab12cd")).toBe("reviewer")
		expect(agentNameFromToolName("run_commands")).toBe("run_commands")
	})
})

describe("SubagentRegistry", () => {
	it("tracks a run from start through child events to completion", () => {
		const registry = new SubagentRegistry()
		const started = registry.startRun({ toolCallId: "call-1", toolName: "spawn_agent", prompt: "do the thing" })
		expect(started.status).toBe("running")
		expect(started.name).toBe("subagent")

		registry.recordAgentEvent(childEvent({ type: "iteration_start", iteration: 1 }))
		registry.recordAgentEvent(
			childEvent({
				type: "content_start",
				contentType: "tool",
				toolName: "read_files",
				toolCallId: "t1",
				input: { path: "a.ts" },
			}),
		)
		registry.recordAgentEvent(
			childEvent({
				type: "content_end",
				contentType: "tool",
				toolName: "read_files",
				toolCallId: "t1",
				output: "ok",
				durationMs: 12,
			}),
		)
		registry.recordAgentEvent(childEvent({ type: "content_end", contentType: "text", text: "the answer" }))
		registry.recordAgentEvent(
			childEvent({
				type: "usage",
				inputTokens: 10,
				outputTokens: 5,
				totalInputTokens: 100,
				totalOutputTokens: 20,
				totalCost: 0.5,
			}),
		)
		registry.recordAgentEvent(childEvent({ type: "done", reason: "completed", text: "the answer", iterations: 2 }))

		const run = registry.getRun(started.id)
		expect(run?.status).toBe("completed")
		expect(run?.iterations).toBe(2)
		expect(run?.toolCalls).toBe(1)
		expect(run?.latestToolCall).toBe("read_files")
		expect(run?.inputTokens).toBe(100)
		expect(run?.outputTokens).toBe(20)
		expect(run?.cost).toBe(0.5)
		expect(run?.blocks).toEqual([{ kind: "text", text: "the answer" }])
		expect(run?.toolCallDetails[0]).toMatchObject({ id: "t1", name: "read_files", outputSummary: "ok", durationMs: 12 })

		const [summary] = registry.summaries()
		expect(summary.id).toBe(started.id)
		expect(summary.resultPreview).toBe("the answer")
		expect(summary.status).toBe("completed")
	})

	it("marks a run failed on a terminal child error and binds runs FIFO", () => {
		const registry = new SubagentRegistry()
		const first = registry.startRun({ toolCallId: "call-1", toolName: "spawn_agent", prompt: "one" })
		const second = registry.startRun({ toolCallId: "call-2", toolName: "subagent_quick", prompt: "two" })

		registry.recordAgentEvent({
			...childEvent({ type: "error", error: new Error("boom"), recoverable: false, iteration: 1 }),
			agentId: "sub-1",
		} as AgentEvent)

		expect(registry.getRun(first.id)?.status).toBe("failed")
		expect(registry.getRun(first.id)?.error).toBe("boom")
		expect(registry.getRun(second.id)?.status).toBe("running")
	})

	it("completes from the parent side and cancels running runs", () => {
		const registry = new SubagentRegistry()
		const run = registry.startRun({ toolCallId: "call-1", toolName: "spawn_agent", prompt: "p" })
		registry.updateProgress("call-1", { toolCalls: 3, inputTokens: 7 })
		expect(registry.getRun(run.id)?.toolCalls).toBe(3)

		registry.cancelRunning()
		expect(registry.getRun(run.id)?.status).toBe("cancelled")

		const done = registry.completeRun("call-1", { result: "ok", inputTokens: 9 })
		expect(done?.status).toBe("completed")
		expect(done?.inputTokens).toBe(9)
		expect(registry.completeRun("missing", {})).toBeUndefined()
	})

	it("evicts old runs and clears at conversation boundaries", () => {
		const registry = new SubagentRegistry()
		for (let index = 0; index < MAX_SUBAGENT_RUNS + 3; index++) {
			registry.startRun({ toolCallId: `call-${index}`, toolName: "spawn_agent", prompt: `p${index}` })
		}
		expect(registry.summaries()).toHaveLength(MAX_SUBAGENT_RUNS)
		expect(registry.getRunByToolCall("call-0")).toBeUndefined()
		expect(registry.getRunByToolCall(`call-${MAX_SUBAGENT_RUNS + 2}`)).toBeDefined()

		registry.clear()
		expect(registry.summaries()).toHaveLength(0)
	})
})
