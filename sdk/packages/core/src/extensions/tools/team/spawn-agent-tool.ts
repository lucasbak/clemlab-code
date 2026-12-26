/**
 * Reusable spawn_agent tool for delegating tasks to sub-agents.
 */

import {
	type AgentConfig,
	type AgentEvent,
	type AgentHooks,
	type AgentResult,
	type AgentTool,
	type AgentToolContext,
	type BasicLogger,
	createTool,
	type HookErrorMode,
	type ITelemetryService,
	type ToolApprovalRequest,
	type ToolApprovalResult,
	type ToolPolicy,
	zodToJsonSchema,
} from "@cline/shared";
import { z } from "zod";
import {
	type AgentPipelineStageContext,
	type AgentPipelineStageResult,
	type AgentSpec,
	createDelegatedStageAgent,
	createPipelineProgressObservers,
	runAgentPipeline,
} from "./agent-pipeline";
import {
	createDelegatedAgent,
	type DelegatedAgentConfigProvider,
} from "./delegated-agent";

type AgentExtension = NonNullable<AgentConfig["extensions"]>[number];
type AgentFinishReason = AgentResult["finishReason"];

export const SpawnAgentStageSchema = z.object({
	name: z
		.string()
		.trim()
		.min(1)
		.describe('Short stage label, e.g. "scan" or "critique".'),
	prompt: z
		.string()
		.trim()
		.min(1)
		.describe(
			'Instruction for this stage. "{{input}}" is replaced by the task for the first stage and by the previous stage\'s answer after that; without the placeholder the input is appended below the prompt.',
		),
});

export type SpawnAgentStageInput = z.infer<typeof SpawnAgentStageSchema>;

export const SpawnAgentInputSchema = z.object({
	systemPrompt: z
		.string()
		.describe("System prompt defining the sub-agent's behavior"),
	task: z.string().describe("Task for the sub-agent to complete"),
	stages: z
		.array(SpawnAgentStageSchema)
		.optional()
		.describe(
			"Optional ordered stages: run the task as a pipeline, one sub-agent per stage, each given the previous stage's answer. The result is the last stage's answer. Omit this for a single pass.",
		),
});

export type SpawnAgentInput = z.infer<typeof SpawnAgentInputSchema>;

export interface SpawnAgentOutput {
	text: string;
	iterations: number;
	finishReason: AgentFinishReason;
	usage: {
		inputTokens: number;
		outputTokens: number;
	};
}

export interface SubAgentStartContext {
	subAgentId: string;
	conversationId: string;
	parentAgentId: string;
	input: SpawnAgentInput;
}

export interface SubAgentEndContext {
	subAgentId: string;
	conversationId: string;
	parentAgentId: string;
	input: SpawnAgentInput;
	result?: SpawnAgentOutput;
	agentResult?: AgentResult;
	error?: Error;
}

export interface SpawnAgentToolConfig {
	configProvider: DelegatedAgentConfigProvider;
	defaultMaxIterations?: number;
	subAgentTools?: AgentTool[];
	createSubAgentTools?: (
		input: SpawnAgentInput,
		context: AgentToolContext,
	) => AgentTool[] | Promise<AgentTool[]>;
	onSubAgentEvent?: (event: AgentEvent) => void;
	/**
	 * Lifecycle hooks forwarded to spawned sub-agent runs.
	 */
	hooks?: AgentHooks;
	/**
	 * Extension list forwarded to spawned sub-agent runs.
	 */
	extensions?: AgentExtension[];
	/**
	 * Error handling mode for forwarded lifecycle hooks.
	 */
	hookErrorMode?: HookErrorMode;
	/**
	 * Called after a sub-agent instance is created and before it starts running.
	 * Errors are ignored so lifecycle observers cannot break task execution.
	 */
	onSubAgentStart?: (context: SubAgentStartContext) => void | Promise<void>;
	/**
	 * Called once a sub-agent run finishes (success or error).
	 * Errors are ignored so lifecycle observers cannot break task execution.
	 */
	onSubAgentEnd?: (context: SubAgentEndContext) => void | Promise<void>;
	/**
	 * Optional per-tool policy for spawned sub-agents.
	 */
	toolPolicies?: Record<string, ToolPolicy>;
	/**
	 * Optional approval callback for spawned sub-agent tool calls.
	 */
	requestToolApproval?: (
		request: ToolApprovalRequest,
	) => Promise<ToolApprovalResult> | ToolApprovalResult;
	/**
	 * Optional logger forwarded to spawned sub-agent runs.
	 */
	logger?: BasicLogger;
	telemetry?: ITelemetryService;
}

/**
 * Best-effort lifecycle notification: an observer that throws or rejects must
 * not break the run, and a pipeline has to keep sequencing stages.
 */
function notifySubAgent(fire: (() => void | Promise<void>) | undefined): void {
	if (!fire) {
		return;
	}
	try {
		void Promise.resolve(fire()).catch(() => {});
	} catch {
		// Best-effort observer callback.
	}
}

/** The end-context half a finished stage contributes: its result, or its error. */
function subAgentEndOutcome(
	stageResult: AgentPipelineStageResult,
): Pick<SubAgentEndContext, "result" | "error"> {
	if (stageResult.error) {
		return { error: new Error(stageResult.error) };
	}
	return {
		result: {
			text: stageResult.text,
			iterations: stageResult.iterations,
			finishReason: stageResult.finishReason,
			usage: {
				inputTokens: stageResult.usage.inputTokens,
				outputTokens: stageResult.usage.outputTokens,
			},
		},
	};
}

/**
 * Run `spawn_agent` with inline stages: one delegated subagent per stage, in
 * order, each given the previous stage's answer. The result is the last
 * stage's text with the pipeline's totals, so the parent sees one subagent run
 * whether it asked for one pass or several.
 *
 * Unlike a configured agent's pipeline, the single-pass lifecycle callbacks do
 * fire here, once per stage: `spawn_agent` promises start/end per subagent
 * instance and each stage is one.
 */
async function runSpawnAgentPipeline(
	input: SpawnAgentInput,
	context: AgentToolContext,
	config: SpawnAgentToolConfig,
	tools: AgentTool[],
): Promise<SpawnAgentOutput> {
	const spec: AgentSpec = {
		name: "subagent",
		systemPrompt: input.systemPrompt,
		maxIterations: config.defaultMaxIterations,
		stages: input.stages ?? [],
	};
	const stageAgents = new Map<
		number,
		{ agentId: string; conversationId: string }
	>();
	const progress = createPipelineProgressObservers(context);
	const stageInput = (
		stageContext: AgentPipelineStageContext,
	): SpawnAgentInput => ({
		systemPrompt: input.systemPrompt,
		task: stageContext.stage.prompt,
	});

	const result = await runAgentPipeline(spec, input.task, {
		createStageAgent: async (stageContext) => {
			const runner = await createDelegatedStageAgent(
				{
					configProvider: config.configProvider,
					tools,
					parentAgentId: context.agentId,
					toolCallId: context.toolCallId,
					abortSignal: context.signal,
					onEvent: config.onSubAgentEvent,
					hookErrorMode: config.hookErrorMode,
				},
				stageContext,
			);
			const agentId = runner.agentId;
			if (agentId) {
				const conversationId = runner.conversationId ?? "";
				stageAgents.set(stageContext.stageIndex, { agentId, conversationId });
				notifySubAgent(() =>
					config.onSubAgentStart?.({
						subAgentId: agentId,
						conversationId,
						parentAgentId: context.agentId,
						input: stageInput(stageContext),
					}),
				);
			}
			return runner;
		},
		onStageStart: progress.onStageStart,
		onStageEnd: (stageContext, stageResult) => {
			progress.onStageEnd(stageContext, stageResult);
			const stage = stageAgents.get(stageContext.stageIndex);
			if (!stage) {
				return;
			}
			notifySubAgent(() =>
				config.onSubAgentEnd?.({
					subAgentId: stage.agentId,
					conversationId: stage.conversationId,
					parentAgentId: context.agentId,
					input: stageInput(stageContext),
					...subAgentEndOutcome(stageResult),
				}),
			);
		},
	});
	return {
		text: result.text,
		iterations: result.iterations,
		finishReason: result.finishReason,
		usage: result.usage,
	};
}

/**
 * Create a spawn_agent tool that can run a delegated task with a focused sub-agent.
 */
export function createSpawnAgentTool(
	config: SpawnAgentToolConfig,
): AgentTool<SpawnAgentInput, SpawnAgentOutput> {
	return createTool<SpawnAgentInput, SpawnAgentOutput>({
		name: "spawn_agent",
		executionMode: "parallel",
		description: `Spawn a sub-agent with custom instructions for a specialized task. Waits for the sub-agent to finish and returns its result before your next step. Pass \`stages\` to run the task as a multi-pass pipeline instead: each stage is its own sub-agent that receives the previous stage's answer, and the result is the last stage's answer.`,
		inputSchema: zodToJsonSchema(SpawnAgentInputSchema),
		execute: async (input, context) => {
			const tools = config.createSubAgentTools
				? await config.createSubAgentTools(input, context)
				: (config.subAgentTools ?? []);

			if (input.stages && input.stages.length > 0) {
				return runSpawnAgentPipeline(input, context, config, tools);
			}

			const subAgent = createDelegatedAgent({
				kind: "subagent",
				prompt: input.systemPrompt,
				configProvider: config.configProvider,
				tools,
				maxIterations: config.defaultMaxIterations,
				parentAgentId: context.agentId,
				abortSignal: context.signal,
				onEvent: config.onSubAgentEvent,
				hookErrorMode: config.hookErrorMode,
				toolPolicies: config.toolPolicies,
				requestToolApproval: config.requestToolApproval,
			});
			const subAgentId = subAgent.getAgentId();
			const conversationId = subAgent.getConversationId();
			const parentAgentId = context.agentId;
			if (config.onSubAgentStart) {
				try {
					await config.onSubAgentStart({
						subAgentId,
						conversationId,
						parentAgentId,
						input,
					});
				} catch {
					// Best-effort observer callback.
				}
			}
			try {
				const result = await subAgent.run(input.task);
				const output: SpawnAgentOutput = {
					text: result.text,
					iterations: result.iterations,
					finishReason: result.finishReason,
					usage: {
						inputTokens: result.usage.inputTokens,
						outputTokens: result.usage.outputTokens,
					},
				};
				if (config.onSubAgentEnd) {
					try {
						await config.onSubAgentEnd({
							subAgentId,
							conversationId,
							parentAgentId,
							input,
							result: output,
							agentResult: result,
						});
					} catch {
						// Best-effort observer callback.
					}
				}
				return output;
			} catch (error) {
				if (config.onSubAgentEnd) {
					try {
						await config.onSubAgentEnd({
							subAgentId,
							conversationId,
							parentAgentId,
							input,
							error: error instanceof Error ? error : new Error(String(error)),
						});
					} catch {
						// Best-effort observer callback.
					}
				}
				throw error;
			}
		},
		timeoutMs: 300000,
		retryable: false,
	});
}
