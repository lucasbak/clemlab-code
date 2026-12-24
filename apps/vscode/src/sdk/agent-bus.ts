import type { AgentEvent } from "@cline/shared"
import type { AgentSnapshot } from "@shared/ExtensionMessage"

/**
 * Per-conversation agent state, built from the agent events the session stream
 * already carries.
 *
 * Core stamps `agentId` and `parentAgentId` on every event it emits, so one
 * stream is enough to know which agent is doing what: the event with no parent
 * belongs to the conversation's own agent, every event with a parent to a
 * subagent it delegated to. The bus keeps one snapshot per agent so the
 * webview can show live status (running, current step, elapsed, tokens)
 * instead of reconstructing it from transcript rows.
 */

export interface AgentSeed {
	id: string
	role?: string
	subject?: string
	purpose?: string
	modelId?: string
	parentId?: string
	startedAt?: number
}

/** Identity of the conversation's own agent, known before its first event. */
export interface MainAgentSeed {
	subject?: string
	purpose?: string
	modelId?: string
}

export interface AgentBusOptions {
	/** Display name for a child agent the bus has not named itself. */
	nameForAgent?: (agentId: string) => string | undefined
	now?: () => number
}

/** Keeps the snapshot list bounded on a long conversation. */
export const MAX_TRACKED_AGENTS = 20

const DEFAULT_MAIN_ROLE = "main"
const DEFAULT_CHILD_ROLE = "subagent"

export class AgentBus {
	private readonly agents = new Map<string, AgentSnapshot>()
	private readonly now: () => number
	private readonly nameForAgent?: (agentId: string) => string | undefined
	private mainSeed: MainAgentSeed | undefined
	private mainAgentId: string | undefined

	constructor(options: AgentBusOptions = {}) {
		this.now = options.now ?? (() => Date.now())
		this.nameForAgent = options.nameForAgent
	}

	/**
	 * Records what the conversation is about (the user's request, the model)
	 * before the main agent's first event. Applied to whichever agent turns out
	 * to be the main one.
	 */
	seedMain(seed: MainAgentSeed): void {
		this.mainSeed = { ...this.mainSeed, ...seed }
		if (this.mainAgentId) {
			this.applyMainSeed(this.agents.get(this.mainAgentId))
		}
	}

	/** Registers or updates an agent's identity. */
	seed(input: AgentSeed): AgentSnapshot {
		const agent = this.ensure(input.id, input.parentId, input.startedAt)
		if (input.role) {
			agent.role = input.role
		}
		if (input.subject !== undefined) {
			agent.subject = input.subject
		}
		if (input.purpose !== undefined) {
			agent.purpose = input.purpose
		}
		if (input.modelId !== undefined) {
			agent.modelId = input.modelId
		}
		return agent
	}

	/** Applies one agent event — the main agent's or a subagent's. */
	observe(event: AgentEvent): void {
		const id = event.agentId
		if (!id) {
			return
		}
		const agent = this.ensure(id, event.parentAgentId ?? undefined)
		const now = this.now()

		switch (event.type) {
			case "iteration_start":
				agent.status = "running"
				agent.iterations = Math.max(agent.iterations, event.iteration)
				agent.currentStep = "Thinking"
				break
			case "content_start":
				agent.status = "running"
				if (event.contentType === "tool") {
					agent.currentTool = event.toolName ?? agent.currentTool
					agent.currentStep = event.toolName ?? agent.currentStep
				} else if (event.contentType === "reasoning") {
					agent.currentStep = "Thinking"
				} else if (event.contentType === "text") {
					agent.currentStep = "Writing"
				}
				break
			case "content_update":
				if (event.toolName) {
					agent.currentTool = event.toolName
					agent.currentStep = event.toolName
				}
				break
			case "content_end":
				if (event.contentType === "tool") {
					agent.toolCalls += 1
					agent.currentTool = undefined
					agent.currentStep = "Thinking"
				}
				break
			case "usage":
				agent.inputTokens = Math.max(agent.inputTokens, event.totalInputTokens ?? 0)
				agent.outputTokens = Math.max(agent.outputTokens, event.totalOutputTokens ?? 0)
				if (typeof event.totalCost === "number") {
					agent.cost = Math.max(agent.cost, event.totalCost)
				}
				break
			case "done":
				agent.iterations = Math.max(agent.iterations, event.iterations ?? 0)
				if (event.reason === "error") {
					agent.status = "failed"
					agent.error = agent.error ?? (event.text.trim() || "Agent finished with an error")
				} else if (agent.status !== "failed") {
					agent.status = "completed"
				}
				agent.endedAt = agent.endedAt ?? now
				agent.currentTool = undefined
				agent.currentStep = undefined
				break
			case "error":
				if (event.recoverable === false) {
					agent.status = "failed"
					agent.error = event.error?.message ?? agent.error ?? "Agent failed"
					agent.endedAt = agent.endedAt ?? now
				}
				break
			case "iteration_end":
			case "notice":
				break
		}
	}

	/** Marks an agent's status directly (cancellation, awaiting approval). */
	setStatus(id: string, status: AgentSnapshot["status"], error?: string): void {
		const agent = this.agents.get(id)
		if (!agent) {
			return
		}
		agent.status = status
		if (error !== undefined) {
			agent.error = error
		}
		if (status === "completed" || status === "failed" || status === "cancelled") {
			agent.endedAt = agent.endedAt ?? this.now()
			agent.currentTool = undefined
			agent.currentStep = undefined
		}
	}

	/** Marks every running agent cancelled (task cancel / clear). */
	cancelRunning(): void {
		for (const agent of this.agents.values()) {
			if (agent.status === "running" || agent.status === "pending") {
				this.setStatus(agent.id, "cancelled")
			}
		}
	}

	/** The main agent's id, once its first event has arrived. */
	get mainId(): string | undefined {
		return this.mainAgentId
	}

	/** Main agent first, then children by start time. */
	snapshots(): AgentSnapshot[] {
		return Array.from(this.agents.values()).sort((a, b) => {
			if (a.id === this.mainAgentId) {
				return -1
			}
			if (b.id === this.mainAgentId) {
				return 1
			}
			return a.startedAt - b.startedAt
		})
	}

	/** Drops every agent (new task / conversation boundary). */
	clear(): void {
		this.agents.clear()
		this.mainAgentId = undefined
		this.mainSeed = undefined
	}

	private ensure(id: string, parentId?: string | null, startedAt?: number): AgentSnapshot {
		const existing = this.agents.get(id)
		if (existing) {
			if (parentId && !existing.parentId) {
				existing.parentId = parentId
			}
			return existing
		}
		const isMain = !parentId && !this.mainAgentId
		const agent: AgentSnapshot = {
			id,
			parentId: parentId ?? undefined,
			role: isMain ? DEFAULT_MAIN_ROLE : (this.nameForAgent?.(id) ?? DEFAULT_CHILD_ROLE),
			status: "pending",
			startedAt: startedAt ?? this.now(),
			iterations: 0,
			toolCalls: 0,
			inputTokens: 0,
			outputTokens: 0,
			cost: 0,
		}
		this.agents.set(id, agent)
		if (isMain) {
			this.mainAgentId = id
			this.applyMainSeed(agent)
		}
		this.evictOldAgents()
		return agent
	}

	private applyMainSeed(agent: AgentSnapshot | undefined): void {
		if (!agent || !this.mainSeed) {
			return
		}
		if (agent.subject === undefined && this.mainSeed.subject !== undefined) {
			agent.subject = this.mainSeed.subject
		}
		if (agent.purpose === undefined && this.mainSeed.purpose !== undefined) {
			agent.purpose = this.mainSeed.purpose
		}
		if (agent.modelId === undefined && this.mainSeed.modelId !== undefined) {
			agent.modelId = this.mainSeed.modelId
		}
	}

	private evictOldAgents(): void {
		while (this.agents.size > MAX_TRACKED_AGENTS) {
			const oldest = Array.from(this.agents.values())
				.filter((agent) => agent.id !== this.mainAgentId)
				.sort((a, b) => a.startedAt - b.startedAt)[0]
			if (!oldest) {
				return
			}
			this.agents.delete(oldest.id)
		}
	}
}
