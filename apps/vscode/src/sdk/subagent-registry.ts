import type { AgentEvent } from "@cline/shared"
import type { SubagentRunSummary } from "@shared/ExtensionMessage"

/**
 * Per-subagent run records derived from the parent's delegation tool calls and
 * the child agents' own `AgentEvent` stream.
 *
 * The transcript only carries aggregate `say:"subagent"` status rows; the
 * registry keeps the individual runs (prompt, blocks, tool calls, result) so
 * the Agent map and the `StateService.getSubagentRun` RPC can show a real
 * per-subagent transcript.
 *
 * Memory is bounded: the last {@link MAX_SUBAGENT_RUNS} runs are kept, each run
 * holds at most {@link MAX_BLOCKS_PER_RUN} blocks and about
 * {@link MAX_RUN_BYTES} of text.
 */

export type SubagentRunStatus = "pending" | "running" | "completed" | "failed" | "cancelled"

export interface SubagentRunBlock {
	/**
	 * `text` / `reasoning` are model output; `stage` is a pipeline boundary
	 * ("Stage 2/3 · critique") marking which stage the blocks after it came from.
	 */
	kind: "text" | "reasoning" | "stage"
	text: string
}

export interface SubagentRunToolCall {
	id: string
	name: string
	inputSummary?: string
	outputSummary?: string
	error?: string
	durationMs?: number
}

/** Full run record (returned by `StateService.getSubagentRun`). */
export interface SubagentRun {
	id: string
	toolCallId?: string
	toolName: string
	/** Display name: the configured agent name, or "subagent" for `spawn_agent`. */
	name: string
	modelId?: string
	prompt: string
	status: SubagentRunStatus
	startedAt: number
	updatedAt: number
	endedAt?: number
	iterations: number
	toolCalls: number
	inputTokens: number
	outputTokens: number
	cost: number
	latestToolCall?: string
	result?: string
	error?: string
	blocks: SubagentRunBlock[]
	toolCallDetails: SubagentRunToolCall[]
}

/** List view published in `ExtensionState.subagentRuns`. */
export type { SubagentRunSummary } from "@shared/ExtensionMessage"

export const MAX_SUBAGENT_RUNS = 20
export const MAX_BLOCKS_PER_RUN = 500
export const MAX_RUN_BYTES = 200 * 1024

const PREVIEW_CHARS = 400
const SUMMARY_CHARS = 600

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function summarizeValue(value: unknown, max = SUMMARY_CHARS): string | undefined {
	if (value === undefined || value === null) {
		return undefined
	}
	let text: string
	if (typeof value === "string") {
		text = value
	} else {
		try {
			text = JSON.stringify(value)
		} catch {
			text = String(value)
		}
	}
	const single = text.replace(/\s+/g, " ").trim()
	return single ? truncate(single, max) : undefined
}

/** `spawn_agent` → "subagent"; `subagent_quick` → "quick"; long names carry a `_<hash>` suffix. */
export function agentNameFromToolName(toolName: string): string {
	if (toolName === "spawn_agent") {
		return "subagent"
	}
	if (!toolName.startsWith("subagent_")) {
		return toolName
	}
	const rest = toolName.slice("subagent_".length)
	const match = /^(.*)_([0-9a-z]{6})$/.exec(rest)
	return (match ? match[1] : rest) || "subagent"
}

/** The delegating tool call a pipeline stage notice names, when it names one. */
function stageToolCallId(event: AgentEvent): string | undefined {
	if (event.type !== "notice" || typeof event.metadata?.stage !== "string") {
		return undefined
	}
	const toolCallId = event.metadata.toolCallId
	return typeof toolCallId === "string" ? toolCallId : undefined
}

function runBytes(run: SubagentRun): number {
	let bytes = run.result?.length ?? 0
	for (const block of run.blocks) {
		bytes += block.text.length
	}
	for (const tool of run.toolCallDetails) {
		bytes += (tool.inputSummary?.length ?? 0) + (tool.outputSummary?.length ?? 0) + (tool.error?.length ?? 0)
	}
	return bytes
}

export interface StartRunInput {
	toolCallId?: string
	toolName: string
	prompt: string
	modelId?: string
	startedAt?: number
}

export interface RunProgressInput {
	toolCalls?: number
	inputTokens?: number
	outputTokens?: number
	totalCost?: number
	latestToolCall?: string
}

export interface CompleteRunInput {
	result?: string
	error?: string
	inputTokens?: number
	outputTokens?: number
	cost?: number
}

export class SubagentRegistry {
	private readonly runs = new Map<string, SubagentRun>()
	private readonly runIdByToolCall = new Map<string, string>()
	private readonly runIdByAgent = new Map<string, string>()
	/** Runs whose child agent has not been identified yet, in start order. */
	private unboundRunIds: string[] = []
	/**
	 * Runs the parent's tool call has finished with (`completeRun`), or that
	 * were cancelled. A pipeline runs several child agents under one tool call:
	 * until that call returns, the run stays open for the next stage's agent.
	 */
	private readonly closedRunIds = new Set<string>()
	private nextRunNumber = 1

	/** Registers a delegation tool call that is about to run a subagent. */
	startRun(input: StartRunInput): SubagentRun {
		const startedAt = input.startedAt ?? Date.now()
		const run: SubagentRun = {
			id: `run-${this.nextRunNumber++}`,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			name: agentNameFromToolName(input.toolName),
			modelId: input.modelId,
			prompt: input.prompt,
			status: "running",
			startedAt,
			updatedAt: startedAt,
			iterations: 0,
			toolCalls: 0,
			inputTokens: 0,
			outputTokens: 0,
			cost: 0,
			blocks: [],
			toolCallDetails: [],
		}
		this.runs.set(run.id, run)
		if (run.toolCallId) {
			this.runIdByToolCall.set(run.toolCallId, run.id)
		}
		this.unboundRunIds.push(run.id)
		this.evictOldRuns()
		return run
	}

	/** Applies parent-side progress (from the delegation tool's content_update events). */
	updateProgress(toolCallId: string, progress: RunProgressInput): void {
		const run = this.getRunByToolCall(toolCallId)
		if (!run) {
			return
		}
		if (typeof progress.toolCalls === "number") {
			run.toolCalls = Math.max(run.toolCalls, progress.toolCalls)
		}
		if (typeof progress.inputTokens === "number") {
			run.inputTokens = Math.max(run.inputTokens, progress.inputTokens)
		}
		if (typeof progress.outputTokens === "number") {
			run.outputTokens = Math.max(run.outputTokens, progress.outputTokens)
		}
		if (typeof progress.totalCost === "number") {
			run.cost = Math.max(run.cost, progress.totalCost)
		}
		if (progress.latestToolCall) {
			run.latestToolCall = progress.latestToolCall
		}
		run.updatedAt = Date.now()
	}

	/** Finalizes the run when the delegation tool call returns. */
	completeRun(toolCallId: string, input: CompleteRunInput): SubagentRun | undefined {
		const run = this.getRunByToolCall(toolCallId)
		if (!run) {
			return undefined
		}
		if (typeof input.inputTokens === "number") {
			run.inputTokens = Math.max(run.inputTokens, input.inputTokens)
		}
		if (typeof input.outputTokens === "number") {
			run.outputTokens = Math.max(run.outputTokens, input.outputTokens)
		}
		if (typeof input.cost === "number") {
			run.cost = Math.max(run.cost, input.cost)
		}
		if (input.error) {
			run.status = "failed"
			run.error = input.error
		} else {
			run.status = "completed"
			if (input.result !== undefined) {
				run.result = input.result
			}
		}
		const now = Date.now()
		run.updatedAt = now
		run.endedAt = run.endedAt ?? now
		this.closedRunIds.add(run.id)
		return run
	}

	/** Marks every running run as cancelled (task cancel / clear). */
	cancelRunning(): void {
		const now = Date.now()
		for (const run of this.runs.values()) {
			if (run.status === "running" || run.status === "pending") {
				run.status = "cancelled"
				run.updatedAt = now
				run.endedAt = run.endedAt ?? now
			}
			this.closedRunIds.add(run.id)
		}
	}

	/** Records a child agent's own event against its run. */
	recordAgentEvent(event: AgentEvent): void {
		const agentId = event.agentId
		if (!agentId) {
			return
		}
		const run = this.resolveRunForAgent(agentId, stageToolCallId(event))
		if (!run) {
			return
		}
		const now = Date.now()
		run.updatedAt = now
		if (run.status === "pending") {
			run.status = "running"
		}

		switch (event.type) {
			case "iteration_start":
				run.iterations = Math.max(run.iterations, event.iteration)
				break
			case "content_start":
				if (event.contentType === "tool") {
					run.latestToolCall = event.toolName ?? run.latestToolCall
					this.recordToolStart(run, event.toolCallId, event.toolName, event.input)
				}
				break
			case "content_update":
				if (event.toolName) {
					run.latestToolCall = event.toolName
				}
				break
			case "content_end":
				if (event.contentType === "text") {
					this.appendBlock(run, "text", event.text)
				} else if (event.contentType === "reasoning") {
					this.appendBlock(run, "reasoning", event.reasoning ?? event.text)
				} else if (event.contentType === "tool") {
					run.toolCalls += 1
					this.recordToolEnd(run, event.toolCallId, event.toolName, event.output, event.error, event.durationMs)
					if (event.toolName) {
						run.latestToolCall = event.toolName
					}
				}
				break
			case "usage":
				if (typeof event.totalInputTokens === "number") {
					run.inputTokens = Math.max(run.inputTokens, event.totalInputTokens)
				}
				if (typeof event.totalOutputTokens === "number") {
					run.outputTokens = Math.max(run.outputTokens, event.totalOutputTokens)
				}
				if (typeof event.totalCost === "number") {
					run.cost = Math.max(run.cost, event.totalCost)
				}
				break
			case "done":
				run.iterations = Math.max(run.iterations, event.iterations ?? 0)
				if (event.text) {
					run.result = event.text
				}
				if (event.reason === "error") {
					run.status = "failed"
					run.error = run.error ?? (event.text.trim() || "Subagent finished with an error")
				} else if (run.status !== "failed") {
					run.status = "completed"
				}
				run.endedAt = run.endedAt ?? now
				break
			case "error":
				if (event.recoverable === false) {
					run.status = "failed"
					run.error = event.error?.message ?? run.error ?? "Subagent failed"
					run.endedAt = run.endedAt ?? now
				}
				break
			case "notice":
				// A pipeline stage announces itself with a status notice. Keep it
				// as a block so the transcript shows where each stage begins, and
				// surface the label as the run's current activity.
				if (typeof event.metadata?.stage === "string" && event.message) {
					this.appendBlock(run, "stage", event.message)
					run.latestToolCall = event.message
				}
				break
			case "iteration_end":
				break
		}
	}

	getRun(runId: string): SubagentRun | undefined {
		return this.runs.get(runId)
	}

	/** Display name of the run a child agent id is bound to, when one is known. */
	nameForAgent(agentId: string): string | undefined {
		const runId = this.runIdByAgent.get(agentId)
		return runId ? this.runs.get(runId)?.name : undefined
	}

	getRunByToolCall(toolCallId: string): SubagentRun | undefined {
		const runId = this.runIdByToolCall.get(toolCallId)
		return runId ? this.runs.get(runId) : undefined
	}

	/** Newest-last list of summaries for `ExtensionState.subagentRuns`. */
	summaries(): SubagentRunSummary[] {
		return Array.from(this.runs.values()).map((run) => ({
			id: run.id,
			toolCallId: run.toolCallId,
			toolName: run.toolName,
			name: run.name,
			modelId: run.modelId,
			prompt: run.prompt,
			status: run.status,
			startedAt: run.startedAt,
			endedAt: run.endedAt,
			iterations: run.iterations,
			toolCalls: run.toolCalls,
			inputTokens: run.inputTokens,
			outputTokens: run.outputTokens,
			cost: run.cost,
			latestToolCall: run.latestToolCall,
			resultPreview: run.result
				? truncate(run.result, PREVIEW_CHARS)
				: run.error
					? truncate(run.error, PREVIEW_CHARS)
					: undefined,
			error: run.error,
		}))
	}

	/** Drops every run (new task / conversation boundary). */
	clear(): void {
		this.runs.clear()
		this.runIdByToolCall.clear()
		this.runIdByAgent.clear()
		this.closedRunIds.clear()
		this.unboundRunIds = []
	}

	private resolveRunForAgent(agentId: string, toolCallId?: string): SubagentRun | undefined {
		const bound = this.runIdByAgent.get(agentId)
		if (bound) {
			return this.runs.get(bound)
		}
		// A stage names the tool call it runs under: attribute it exactly, even
		// when other delegations are running in parallel.
		if (toolCallId) {
			const run = this.getRunByToolCall(toolCallId)
			if (run && !this.closedRunIds.has(run.id)) {
				this.runIdByAgent.set(agentId, run.id)
				this.reopenRun(run)
				return run
			}
		}
		// FIFO fallback: the SDK does not tell the parent which subAgentId belongs
		// to which tool call, and parallel delegations start in tool-call order.
		while (this.unboundRunIds.length > 0) {
			const candidateId = this.unboundRunIds.shift() as string
			const candidate = this.runs.get(candidateId)
			if (!candidate || candidate.status !== "running") {
				continue
			}
			this.runIdByAgent.set(agentId, candidateId)
			return candidate
		}
		// A staged agent (pipeline) runs one child agent per stage under a single
		// tool call, so a second agent id appears while the run is still open:
		// join the run whose tool call is still waiting for its result.
		const open = this.latestOpenRun()
		if (!open) {
			return undefined
		}
		this.runIdByAgent.set(agentId, open.id)
		this.reopenRun(open)
		return open
	}

	/** Reopens a run a previous stage's `done` closed while its tool call is open. */
	private reopenRun(run: SubagentRun): void {
		if (run.status === "completed" || run.status === "failed") {
			run.status = "running"
			run.error = undefined
			run.endedAt = undefined
		}
	}

	/** The most recently active run whose parent tool call has not returned yet. */
	private latestOpenRun(): SubagentRun | undefined {
		let candidate: SubagentRun | undefined
		for (const run of this.runs.values()) {
			if (this.closedRunIds.has(run.id) || run.status === "cancelled") {
				continue
			}
			if (!candidate || run.updatedAt >= candidate.updatedAt) {
				candidate = run
			}
		}
		return candidate
	}

	private recordToolStart(
		run: SubagentRun,
		toolCallId: string | undefined,
		toolName: string | undefined,
		input: unknown,
	): void {
		const id = toolCallId ?? `${run.id}-tool-${run.toolCallDetails.length + 1}`
		const existing = run.toolCallDetails.find((tool) => tool.id === id)
		const inputSummary = summarizeValue(input)
		if (existing) {
			existing.name = toolName ?? existing.name
			existing.inputSummary = inputSummary ?? existing.inputSummary
			return
		}
		if (run.toolCallDetails.length >= MAX_BLOCKS_PER_RUN || runBytes(run) >= MAX_RUN_BYTES) {
			return
		}
		run.toolCallDetails.push({ id, name: toolName ?? "tool", inputSummary })
	}

	private recordToolEnd(
		run: SubagentRun,
		toolCallId: string | undefined,
		toolName: string | undefined,
		output: unknown,
		error: string | undefined,
		durationMs: number | undefined,
	): void {
		const id = toolCallId ?? `${run.id}-tool-${run.toolCallDetails.length + 1}`
		let entry = run.toolCallDetails.find((tool) => tool.id === id)
		if (!entry) {
			if (run.toolCallDetails.length >= MAX_BLOCKS_PER_RUN || runBytes(run) >= MAX_RUN_BYTES) {
				return
			}
			entry = { id, name: toolName ?? "tool" }
			run.toolCallDetails.push(entry)
		}
		entry.name = toolName ?? entry.name
		entry.outputSummary = summarizeValue(output)
		entry.error = error ? truncate(error, SUMMARY_CHARS) : undefined
		entry.durationMs = durationMs
	}

	private appendBlock(run: SubagentRun, kind: SubagentRunBlock["kind"], text: string | undefined): void {
		const trimmed = text?.trim()
		if (!trimmed) {
			return
		}
		if (run.blocks.length >= MAX_BLOCKS_PER_RUN) {
			return
		}
		const remaining = MAX_RUN_BYTES - runBytes(run)
		if (remaining <= 0) {
			return
		}
		run.blocks.push({ kind, text: trimmed.length > remaining ? truncate(trimmed, remaining) : trimmed })
	}

	private evictOldRuns(): void {
		while (this.runs.size > MAX_SUBAGENT_RUNS) {
			const oldestId = this.runs.keys().next().value as string | undefined
			if (!oldestId) {
				break
			}
			this.runs.delete(oldestId)
			this.closedRunIds.delete(oldestId)
			this.unboundRunIds = this.unboundRunIds.filter((id) => id !== oldestId)
			for (const [toolCallId, runId] of this.runIdByToolCall) {
				if (runId === oldestId) {
					this.runIdByToolCall.delete(toolCallId)
				}
			}
			for (const [agentId, runId] of this.runIdByAgent) {
				if (runId === oldestId) {
					this.runIdByAgent.delete(agentId)
				}
			}
		}
	}
}
