/**
 * Declarative agent pipelines.
 *
 * An AgentSpec is the data half of an agent: what it is for, which model and
 * tools it may use, and — when the job is a sequence rather than one pass — the
 * ordered stages to run. A stage is itself a small delegated run whose input is
 * the previous stage's answer, so a multi-pass job (scan → critique → verdict)
 * is data, not code.
 *
 * runAgentPipeline owns only the sequencing: which stage runs, what text it is
 * given, and what the pipeline reports back. Building each stage's agent (model
 * overrides, tool allow-list, approvals) belongs to the caller through
 * `createStageAgent`; createDelegatedStageAgent is the default over
 * createDelegatedAgent, and resolveStageRuntimeConfig is the pure part of it.
 */

import type {
	AgentEvent,
	AgentNoticeEvent,
	AgentResult,
	AgentTool,
	AgentToolContext,
	HookErrorMode,
} from "@cline/shared";
import {
	createDelegatedAgent,
	createDelegatedAgentConfigProvider,
	type DelegatedAgentConfigProvider,
	type DelegatedAgentRuntimeConfig,
} from "./delegated-agent";

/** Placeholder in a stage prompt replaced by the input the stage is given. */
export const PIPELINE_INPUT_PLACEHOLDER = "{{input}}";

/** One step of a pipeline: its own instruction, and optionally its own model. */
export interface AgentStageSpec {
	/** Stage label; carried on the stage result so callers can name the step. */
	name: string;
	/**
	 * The stage's instruction. `{{input}}` is replaced by what the stage is
	 * given — the task for the first stage, the previous stage's answer after
	 * that. Without the placeholder the input is appended below the prompt.
	 */
	prompt: string;
	tools?: string[];
	skills?: string[];
	providerId?: string;
	modelId?: string;
	maxIterations?: number;
	/**
	 * Keep going when this stage fails: the next stage receives the error text
	 * as its input instead of the pipeline aborting. Off by default — a
	 * pipeline whose step could not run should not quietly hand a later stage
	 * an error message as if it were an answer.
	 */
	continueOnError?: boolean;
}

/** A declarative agent: identity, defaults, and (optionally) a pipeline. */
export interface AgentSpec {
	name: string;
	description?: string;
	/** System prompt shared by every stage unless the stage overrides it. */
	systemPrompt: string;
	tools?: string[];
	skills?: string[];
	providerId?: string;
	modelId?: string;
	maxIterations?: number;
	/** Ordered stages. Absent or empty means the spec is a single-pass agent. */
	stages?: AgentStageSpec[];
}

/**
 * The prompt a stage actually receives. A `{{input}}` placeholder takes the
 * input inline (every occurrence); a prompt without one gets the input
 * appended after a blank line, so a stage never silently loses what came
 * before it.
 */
export function resolveStagePrompt(prompt: string, input: string): string {
	if (prompt.includes(PIPELINE_INPUT_PLACEHOLDER)) {
		return prompt.split(PIPELINE_INPUT_PLACEHOLDER).join(input);
	}
	if (!input.trim()) {
		return prompt;
	}
	return `${prompt}\n\n${input}`;
}

/**
 * The runtime config one stage runs with: the spec's provider/model/iteration
 * defaults over the parent session's, then the stage's own overrides on top.
 * Pure, so the precedence is testable without constructing an agent.
 */
export function resolveStageRuntimeConfig(
	base: DelegatedAgentRuntimeConfig,
	spec: AgentSpec,
	stage: AgentStageSpec,
): DelegatedAgentRuntimeConfig {
	return {
		...base,
		providerId: stage.providerId ?? spec.providerId ?? base.providerId,
		modelId: stage.modelId ?? spec.modelId ?? base.modelId,
		maxIterations:
			stage.maxIterations ?? spec.maxIterations ?? base.maxIterations,
	};
}

/** A stage's agent, reduced to the one thing sequencing needs from it. */
export interface AgentStageRunner {
	/**
	 * The stage agent's id, when the runner has one. Observers use it to
	 * attribute the agent's events to the run the tool call owns.
	 */
	agentId?: string;
	/** The stage agent's conversation id, when the runner has one. */
	conversationId?: string;
	run(prompt: string): Promise<AgentResult>;
}

export interface StageNoticeIdentity {
	agentId: string;
	conversationId?: string;
	parentAgentId?: string;
	/** The delegating tool call this stage runs under, when the host knows it. */
	toolCallId?: string;
}

/**
 * The status notice a stage announces itself with: `Stage 2/3 · critique`.
 * Emitted on the stage agent's own id, so a host that tracks a delegation
 * tool's children binds this agent to the run and shows which stage is
 * running. `metadata` carries the raw stage fields for consumers that want
 * to render them their own way.
 */
export function buildStageNoticeEvent(
	context: AgentPipelineStageContext,
	identity: StageNoticeIdentity,
): AgentNoticeEvent {
	return {
		type: "notice",
		noticeType: "status",
		displayRole: "status",
		message: pipelineStageLabel(context),
		metadata: {
			stage: context.stage.name,
			stageIndex: context.stageIndex,
			stageCount: context.stageCount,
			agentName: context.spec.name,
			...(identity.toolCallId ? { toolCallId: identity.toolCallId } : {}),
		},
		agentId: identity.agentId,
		conversationId: identity.conversationId,
		parentAgentId: identity.parentAgentId,
	};
}

export interface AgentPipelineStageContext {
	spec: AgentSpec;
	stage: AgentStageSpec;
	stageIndex: number;
	stageCount: number;
}

export interface AgentPipelineDeps {
	/** Build the agent for one stage. Called once per stage, in order. */
	createStageAgent: (
		context: AgentPipelineStageContext,
	) => AgentStageRunner | Promise<AgentStageRunner>;
	/**
	 * Progress observers. Called once per stage, in order, so a host can show
	 * which stage is running and how far the pipeline has got. A throwing
	 * observer would break the run, so implementations should not throw.
	 */
	onStageStart?: (context: AgentPipelineStageContext) => void;
	onStageEnd?: (
		context: AgentPipelineStageContext,
		result: AgentPipelineStageResult,
	) => void;
}

export interface AgentPipelineStageUsage {
	inputTokens: number;
	outputTokens: number;
}

export interface AgentPipelineStageResult {
	name: string;
	/** The resolved prompt this stage was given. */
	prompt: string;
	text: string;
	iterations: number;
	toolCalls: number;
	finishReason: AgentResult["finishReason"];
	usage: AgentPipelineStageUsage;
	/** Set when the stage threw and `continueOnError` let the pipeline go on. */
	error?: string;
}

export interface AgentPipelineResult {
	/** The last stage's answer — what the pipeline produced. */
	text: string;
	iterations: number;
	finishReason: AgentResult["finishReason"];
	usage: AgentPipelineStageUsage;
	stages: AgentPipelineStageResult[];
}

/**
 * A stage failed and the pipeline stopped there. Carries the stages that did
 * run so a caller can report which step broke and what it had produced.
 */
export class AgentPipelineError extends Error {
	readonly stage: string;
	readonly stages: AgentPipelineStageResult[];
	override readonly cause: unknown;

	constructor(options: {
		specName: string;
		stage: string;
		cause: unknown;
		stages: AgentPipelineStageResult[];
	}) {
		const message =
			options.cause instanceof Error
				? options.cause.message
				: String(options.cause);
		super(
			`Agent "${options.specName}" failed at stage "${options.stage}": ${message}`,
		);
		this.name = "AgentPipelineError";
		this.stage = options.stage;
		this.stages = options.stages;
		this.cause = options.cause;
	}
}

/**
 * Run a spec's stages in order, handing each stage the previous stage's
 * answer. Returns the last stage's text plus the per-stage results; a stage
 * error aborts with an AgentPipelineError (unless the stage set
 * `continueOnError`).
 */
export async function runAgentPipeline(
	spec: AgentSpec,
	input: string,
	deps: AgentPipelineDeps,
): Promise<AgentPipelineResult> {
	const stages = spec.stages ?? [];
	if (stages.length === 0) {
		throw new Error(`Agent "${spec.name}" has no stages to run.`);
	}

	const results: AgentPipelineStageResult[] = [];
	let carried = input;

	for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
		const stage = stages[stageIndex];
		const prompt = resolveStagePrompt(stage.prompt, carried);
		const context: AgentPipelineStageContext = {
			spec,
			stage,
			stageIndex,
			stageCount: stages.length,
		};
		const agent = await deps.createStageAgent(context);
		deps.onStageStart?.(context);

		let stageResult: AgentPipelineStageResult;
		try {
			const result = await agent.run(prompt);
			stageResult = {
				name: stage.name,
				prompt,
				text: result.text,
				iterations: result.iterations,
				toolCalls: result.toolCalls.length,
				finishReason: result.finishReason,
				usage: {
					inputTokens: result.usage.inputTokens,
					outputTokens: result.usage.outputTokens,
				},
			};
			carried = result.text;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			stageResult = {
				name: stage.name,
				prompt,
				text: "",
				iterations: 0,
				toolCalls: 0,
				finishReason: "error",
				usage: { inputTokens: 0, outputTokens: 0 },
				error: message,
			};
			results.push(stageResult);
			deps.onStageEnd?.(context, stageResult);
			if (!stage.continueOnError) {
				throw new AgentPipelineError({
					specName: spec.name,
					stage: stage.name,
					cause: error,
					stages: results,
				});
			}
			carried = `Stage "${stage.name}" failed: ${message}`;
			continue;
		}
		results.push(stageResult);
		deps.onStageEnd?.(context, stageResult);
	}

	const last = results[results.length - 1];
	return {
		text: last.text,
		iterations: results.reduce((total, stage) => total + stage.iterations, 0),
		finishReason: last.finishReason,
		usage: results.reduce<AgentPipelineStageUsage>(
			(total, stage) => ({
				inputTokens: total.inputTokens + stage.usage.inputTokens,
				outputTokens: total.outputTokens + stage.usage.outputTokens,
			}),
			{ inputTokens: 0, outputTokens: 0 },
		),
		stages: results,
	};
}

/** `Stage 2/3 · critique` — the same label the stage's notice carries. */
export function pipelineStageLabel(context: AgentPipelineStageContext): string {
	return `Stage ${context.stageIndex + 1}/${context.stageCount} · ${context.stage.name}`;
}

export interface PipelineProgressTotals {
	toolCalls: number;
	inputTokens: number;
	outputTokens: number;
}

/**
 * Pushes the pipeline's running totals to the parent tool call, so the host's
 * subagent row shows live stats and the current stage the way it does for a
 * single-pass subagent.
 */
export function reportPipelineProgress(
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

export interface PipelineProgressObservers {
	onStageStart: (context: AgentPipelineStageContext) => void;
	onStageEnd: (
		context: AgentPipelineStageContext,
		result: AgentPipelineStageResult,
	) => void;
}

/**
 * Stage observers that keep the parent's subagent row current: the totals
 * across the stages that already finished, and the label of the stage now
 * running. Spread straight into runAgentPipeline's deps.
 */
export function createPipelineProgressObservers(
	context: AgentToolContext,
): PipelineProgressObservers {
	const totals: PipelineProgressTotals = {
		toolCalls: 0,
		inputTokens: 0,
		outputTokens: 0,
	};
	return {
		onStageStart: (stageContext) =>
			reportPipelineProgress(context, totals, pipelineStageLabel(stageContext)),
		onStageEnd: (_stageContext, stageResult) => {
			totals.toolCalls += stageResult.toolCalls;
			totals.inputTokens += stageResult.usage.inputTokens;
			totals.outputTokens += stageResult.usage.outputTokens;
			reportPipelineProgress(context, totals);
		},
	};
}

export interface DelegatedStageAgentOptions {
	/** Parent session config: connection, hooks, telemetry, logger. */
	configProvider: DelegatedAgentConfigProvider;
	/** Tools for this stage; the caller applies the stage's allow-list. */
	tools?:
		| AgentTool[]
		| ((
				context: AgentPipelineStageContext,
		  ) => AgentTool[] | Promise<AgentTool[]>);
	parentAgentId?: string;
	/** The delegating tool call, so observers can attribute each stage to its run. */
	toolCallId?: string;
	abortSignal?: AbortSignal;
	onEvent?: (event: AgentEvent) => void;
	hookErrorMode?: HookErrorMode;
}

/**
 * The default stage agent: a delegated subagent over createDelegatedAgent,
 * with the stage's provider/model/iteration overrides applied to the parent's
 * runtime config.
 */
export async function createDelegatedStageAgent(
	options: DelegatedStageAgentOptions,
	context: AgentPipelineStageContext,
): Promise<AgentStageRunner> {
	const base = options.configProvider.getRuntimeConfig();
	const configProvider = createDelegatedAgentConfigProvider(
		resolveStageRuntimeConfig(base, context.spec, context.stage),
	);
	const tools =
		typeof options.tools === "function"
			? await options.tools(context)
			: (options.tools ?? []);
	const agent = createDelegatedAgent({
		kind: "subagent",
		prompt: context.spec.systemPrompt,
		configProvider,
		tools,
		maxIterations: context.stage.maxIterations ?? context.spec.maxIterations,
		parentAgentId: options.parentAgentId,
		abortSignal: options.abortSignal,
		onEvent: options.onEvent,
		hookErrorMode: options.hookErrorMode,
	});
	const agentId = agent.getAgentId();
	const conversationId = agent.getConversationId();
	// Announce the stage before its first event, on the stage agent's own id, so
	// the host binds this agent to the delegation tool's run and labels it.
	options.onEvent?.(
		buildStageNoticeEvent(context, {
			agentId,
			conversationId,
			parentAgentId: options.parentAgentId,
			toolCallId: options.toolCallId,
		}),
	);
	return {
		agentId,
		conversationId,
		run: (prompt: string) => agent.run(prompt),
	};
}
