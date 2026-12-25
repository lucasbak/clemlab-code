import {
	type AgentEvent,
	type AgentResult,
	type AgentTool,
	type AgentToolContext,
	createTool,
	type HookErrorMode,
	zodToJsonSchema,
} from "@cline/shared";
import { z } from "zod";
import {
	type AgentPipelineStageContext,
	type AgentStageSpec,
	createDelegatedStageAgent,
	runAgentPipeline,
} from "./agent-pipeline";
import type { ConfiguredAgentConfig } from "./configured-agent-config";
import {
	createDelegatedAgent,
	createDelegatedAgentConfigProvider,
	type DelegatedAgentConfigProvider,
	type DelegatedAgentRuntimeConfig,
} from "./delegated-agent";
import type {
	SpawnAgentOutput,
	SubAgentEndContext,
	SubAgentStartContext,
} from "./spawn-agent-tool";

const CONFIGURED_AGENT_TOOL_NAME_PREFIX = "subagent_";
const CONFIGURED_AGENT_TOOL_NAME_MAX_LENGTH = 64;

const ConfiguredAgentInputSchema = z.object({
	prompt: z.string().trim().min(1).describe("Task for the subagent to perform"),
});

export type ConfiguredAgentInput = z.infer<typeof ConfiguredAgentInputSchema>;

export interface ConfiguredAgentToolDescriptor {
	toolName: string;
	config: ConfiguredAgentConfig;
}

export interface ConfiguredAgentToolConfig {
	configProvider: DelegatedAgentConfigProvider;
	agents: ConfiguredAgentConfig[];
	createSubAgentTools?: (
		agent: ConfiguredAgentConfig,
		input: ConfiguredAgentInput,
		context: AgentToolContext,
	) => AgentTool[] | Promise<AgentTool[]>;
	onSubAgentEvent?: (event: AgentEvent) => void;
	hookErrorMode?: HookErrorMode;
	onSubAgentStart?: (context: SubAgentStartContext) => void | Promise<void>;
	onSubAgentEnd?: (context: SubAgentEndContext) => void | Promise<void>;
}

function sanitizeAgentName(name: string): string {
	let result = "";
	let lastWasUnderscore = true;

	for (const char of name.trim().toLowerCase()) {
		const code = char.charCodeAt(0);
		const isAllowed =
			(code >= 97 && code <= 122) || (code >= 48 && code <= 57) || char === "_";

		if (!isAllowed || char === "_") {
			if (!lastWasUnderscore) {
				result += "_";
				lastWasUnderscore = true;
			}
			continue;
		}

		result += char;
		lastWasUnderscore = false;
	}

	return lastWasUnderscore ? result.slice(0, -1) : result;
}

function hashString(value: string): string {
	let hash = 2166136261;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36);
}

export function buildConfiguredAgentToolName(agentName: string): string {
	const sanitized = sanitizeAgentName(agentName) || "agent";
	const hashSuffix = hashString(agentName).slice(0, 6);
	const base = `${CONFIGURED_AGENT_TOOL_NAME_PREFIX}${sanitized}`;

	if (base.length <= CONFIGURED_AGENT_TOOL_NAME_MAX_LENGTH) {
		return base;
	}

	const maxBodyLength =
		CONFIGURED_AGENT_TOOL_NAME_MAX_LENGTH -
		CONFIGURED_AGENT_TOOL_NAME_PREFIX.length -
		hashSuffix.length -
		1;
	const body = sanitized.slice(0, Math.max(1, maxBodyLength));
	return `${CONFIGURED_AGENT_TOOL_NAME_PREFIX}${body}_${hashSuffix}`.slice(
		0,
		CONFIGURED_AGENT_TOOL_NAME_MAX_LENGTH,
	);
}

export function buildConfiguredAgentToolDescriptors(
	agents: readonly ConfiguredAgentConfig[],
): ConfiguredAgentToolDescriptor[] {
	const usedToolNames = new Set<string>();
	const descriptors: ConfiguredAgentToolDescriptor[] = [];

	for (const config of [...agents].sort((a, b) =>
		a.name.localeCompare(b.name),
	)) {
		const baseName = buildConfiguredAgentToolName(config.name);
		let candidate = baseName;
		let suffix = 2;
		while (usedToolNames.has(candidate)) {
			const suffixText = `_${suffix++}`;
			const maxBaseLength = Math.max(
				1,
				CONFIGURED_AGENT_TOOL_NAME_MAX_LENGTH - suffixText.length,
			);
			candidate = `${baseName.slice(0, maxBaseLength)}${suffixText}`;
		}
		usedToolNames.add(candidate);
		descriptors.push({ toolName: candidate, config });
	}

	return descriptors;
}

function buildAgentRuntimeConfig(
	base: DelegatedAgentRuntimeConfig,
	agent: ConfiguredAgentConfig,
): DelegatedAgentRuntimeConfig {
	return {
		...base,
		providerId: agent.providerId ?? base.providerId,
		modelId: agent.modelId ?? base.modelId,
		maxIterations: agent.maxIterations ?? base.maxIterations,
	};
}

/**
 * A stage as a ConfiguredAgentConfig: the stage's own tools/skills/model win,
 * the spec's values stand in for anything it leaves out. This is what the
 * caller's createSubAgentTools receives, so a stage's tool allow-list is
 * applied by the same filter a single-pass agent's is.
 */
export function stageAsConfiguredAgent(
	spec: ConfiguredAgentConfig,
	stage: AgentStageSpec,
): ConfiguredAgentConfig {
	return {
		...spec,
		tools: stage.tools ?? spec.tools,
		skills: stage.skills ?? spec.skills,
		providerId: stage.providerId ?? spec.providerId,
		modelId: stage.modelId ?? spec.modelId,
		maxIterations: stage.maxIterations ?? spec.maxIterations,
	};
}

/**
 * Run a configured agent that declares `stages`: one delegated subagent per
 * stage, in order, each given the previous stage's answer. The tool result is
 * the last stage's text with the pipeline's totals, matching a single-pass
 * subagent's output shape so the parent sees one subagent run either way.
 *
 * The single-pass `onSubAgentStart`/`onSubAgentEnd` lifecycle callbacks are
 * not fired per stage: they describe one subagent instance, and a pipeline is
 * several. Stage activity reaches observers through `onSubAgentEvent`.
 */
async function runConfiguredAgentPipeline(
	config: ConfiguredAgentConfig,
	input: ConfiguredAgentInput,
	context: AgentToolContext,
	options: ConfiguredAgentToolConfig,
): Promise<SpawnAgentOutput> {
	const totals: PipelineProgressTotals = {
		toolCalls: 0,
		inputTokens: 0,
		outputTokens: 0,
	};
	const result = await runAgentPipeline(config, input.prompt, {
		createStageAgent: (stageContext) =>
			createDelegatedStageAgent(
				{
					configProvider: options.configProvider,
					tools: async (ctx) => {
						const stageConfig = stageAsConfiguredAgent(config, ctx.stage);
						return options.createSubAgentTools
							? await options.createSubAgentTools(stageConfig, input, context)
							: [];
					},
					parentAgentId: context.agentId,
					toolCallId: context.toolCallId,
					abortSignal: context.signal,
					onEvent: options.onSubAgentEvent,
					hookErrorMode: options.hookErrorMode,
				},
				stageContext,
			),
		// Live progress for the parent's subagent row: which stage is running,
		// and the totals so far across the stages that already finished.
		onStageStart: (stageContext) =>
			reportPipelineProgress(context, totals, stageLabel(stageContext)),
		onStageEnd: (_stageContext, stageResult) => {
			totals.toolCalls += stageResult.toolCalls;
			totals.inputTokens += stageResult.usage.inputTokens;
			totals.outputTokens += stageResult.usage.outputTokens;
			reportPipelineProgress(context, totals);
		},
	});
	return {
		text: result.text,
		iterations: result.iterations,
		finishReason: result.finishReason,
		usage: result.usage,
	};
}

/** `Stage 2/3 · critique` — the same label the stage's notice carries. */
function stageLabel(context: AgentPipelineStageContext): string {
	return `Stage ${context.stageIndex + 1}/${context.stageCount} · ${context.stage.name}`;
}

interface PipelineProgressTotals {
	toolCalls: number;
	inputTokens: number;
	outputTokens: number;
}

/**
 * Pushes the pipeline's running totals to the parent tool call, so the host's
 * subagent row shows live stats and the current stage the way it does for a
 * single-pass subagent.
 */
function reportPipelineProgress(
	context: AgentToolContext,
	totals: PipelineProgressTotals,
	latestToolCall?: string,
): void {
	context.emitUpdate?.({
		toolCalls: totals.toolCalls,
		inputTokens: totals.inputTokens,
		outputTokens: totals.outputTokens,
		...(latestToolCall ? { latestToolCall } : {}),
	});
}

export function createConfiguredAgentTools(
	options: ConfiguredAgentToolConfig,
): AgentTool[] {
	return buildConfiguredAgentToolDescriptors(options.agents).map(
		({ toolName, config }) => {
			const tool = createTool<ConfiguredAgentInput, SpawnAgentOutput>({
				name: toolName,
				executionMode: "parallel",
				description: `Use the "${config.name}" subagent: ${config.description}`,
				inputSchema: zodToJsonSchema(ConfiguredAgentInputSchema),
				execute: async (input, context) => {
					if (config.stages && config.stages.length > 0) {
						return runConfiguredAgentPipeline(config, input, context, options);
					}
					const baseRuntimeConfig = options.configProvider.getRuntimeConfig();
					const configProvider = createDelegatedAgentConfigProvider(
						buildAgentRuntimeConfig(baseRuntimeConfig, config),
					);
					const tools = options.createSubAgentTools
						? await options.createSubAgentTools(config, input, context)
						: [];
					// The parent approves delegation; child tools run autonomously,
					// matching generic subagents and teammates. Do not inherit approval policy.
					const subAgent = createDelegatedAgent({
						kind: "subagent",
						prompt: config.systemPrompt,
						configProvider,
						tools,
						maxIterations: config.maxIterations,
						parentAgentId: context.agentId,
						abortSignal: context.signal,
						onEvent: options.onSubAgentEvent,
						hookErrorMode: options.hookErrorMode,
					});
					const subAgentId = subAgent.getAgentId();
					const conversationId = subAgent.getConversationId();
					const parentAgentId = context.agentId;
					const spawnInput = {
						systemPrompt: config.systemPrompt,
						task: input.prompt,
					};

					if (options.onSubAgentStart) {
						try {
							await options.onSubAgentStart({
								subAgentId,
								conversationId,
								parentAgentId,
								input: spawnInput,
							});
						} catch {
							// Best-effort observer callback.
						}
					}

					try {
						const result: AgentResult = await subAgent.run(input.prompt);
						const output: SpawnAgentOutput = {
							text: result.text,
							iterations: result.iterations,
							finishReason: result.finishReason,
							usage: {
								inputTokens: result.usage.inputTokens,
								outputTokens: result.usage.outputTokens,
							},
						};
						if (options.onSubAgentEnd) {
							try {
								await options.onSubAgentEnd({
									subAgentId,
									conversationId,
									parentAgentId,
									input: spawnInput,
									result: output,
									agentResult: result,
								});
							} catch {
								// Best-effort observer callback.
							}
						}
						return output;
					} catch (error) {
						if (options.onSubAgentEnd) {
							try {
								await options.onSubAgentEnd({
									subAgentId,
									conversationId,
									parentAgentId,
									input: spawnInput,
									error:
										error instanceof Error ? error : new Error(String(error)),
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
			return tool as unknown as AgentTool;
		},
	);
}
