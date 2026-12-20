import { GetSubagentRunRequest, GetSubagentRunResponse } from "@shared/proto/cline/state"
import { Controller } from ".."

/**
 * Returns the full record of one subagent run of the current task (blocks +
 * tool call details) for the Agent map drill-down. The run list itself is
 * published in `ExtensionState.subagentRuns`; this RPC only exists so the
 * remote/webview UI does not have to carry every run's transcript in state.
 *
 * Like getTaskMessages, the task must already be open: runs belong to the
 * current task and are cleared at conversation boundaries.
 */
export async function getSubagentRun(controller: Controller, request: GetSubagentRunRequest): Promise<GetSubagentRunResponse> {
	const currentTaskId = controller.task?.taskId
	if (request.taskId && request.taskId !== currentTaskId) {
		throw new Error(`Task not loaded: ${request.taskId}. Open it with showTaskWithId first.`)
	}

	const run = controller.subagentRegistry?.getRun(request.runId)
	if (!run) {
		throw new Error(`Subagent run not found: ${request.runId}`)
	}

	return GetSubagentRunResponse.create({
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
		result: run.result,
		error: run.error,
		blocks: run.blocks.map((block) => ({ kind: block.kind, text: block.text })),
		toolCallDetails: run.toolCallDetails.map((tool) => ({
			id: tool.id,
			name: tool.name,
			inputSummary: tool.inputSummary,
			outputSummary: tool.outputSummary,
			error: tool.error,
			durationMs: tool.durationMs,
		})),
	})
}
