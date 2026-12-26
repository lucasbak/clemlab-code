import type { AgentResult } from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import {
	AgentPipelineError,
	type AgentSpec,
	type AgentStageRunner,
	type AgentStageSpec,
	buildStageNoticeEvent,
	createPipelineProgressObservers,
	PIPELINE_INPUT_PLACEHOLDER,
	pipelineStageLabel,
	resolveStagePrompt,
	resolveStageRuntimeConfig,
	runAgentPipeline,
} from "./agent-pipeline";

function fakeResult(
	text: string,
	inputTokens = 10,
	outputTokens = 5,
	toolCalls = 0,
): AgentResult {
	return {
		text,
		iterations: 1,
		toolCalls: Array.from({ length: toolCalls }, (_, index) => ({
			id: `call-${index}`,
		})),
		finishReason: "completed",
		usage: { inputTokens, outputTokens },
	} as AgentResult;
}

function fakeRunner(
	text: string,
): AgentStageRunner & { run: ReturnType<typeof vi.fn> } {
	return { run: vi.fn(async () => fakeResult(text)) };
}

const pipelineSpec: AgentSpec = {
	name: "review",
	systemPrompt: "You are a reviewer.",
	stages: [
		{ name: "scan", prompt: "Scan the diff." },
		{ name: "critique", prompt: "Critique this review:\n{{input}}" },
	],
};

describe("resolveStagePrompt", () => {
	it("inlines the input where the placeholder is", () => {
		expect(
			resolveStagePrompt("Critique:\n{{input}}\nDone.", "the review"),
		).toBe("Critique:\nthe review\nDone.");
		expect(resolveStagePrompt("{{input}} and {{input}}", "x")).toBe("x and x");
	});

	it("appends the input when the prompt has no placeholder", () => {
		expect(resolveStagePrompt("Scan the diff.", "src/a.ts")).toBe(
			"Scan the diff.\n\nsrc/a.ts",
		);
	});

	it("leaves a prompt alone when there is no input to hand it", () => {
		expect(resolveStagePrompt("Scan the diff.", "   ")).toBe("Scan the diff.");
	});

	it("exports the placeholder it resolves", () => {
		expect(PIPELINE_INPUT_PLACEHOLDER).toBe("{{input}}");
	});
});

describe("resolveStageRuntimeConfig", () => {
	const base = {
		providerId: "anthropic",
		modelId: "claude-sonnet-4-6",
		maxIterations: 12,
	};

	it("lets the stage override the spec, and the spec override the parent", () => {
		const spec: AgentSpec = {
			name: "review",
			systemPrompt: "p",
			providerId: "openai",
			modelId: "gpt-5",
			maxIterations: 4,
		};
		expect(
			resolveStageRuntimeConfig(base, spec, { name: "scan", prompt: "p" }),
		).toMatchObject({
			providerId: "openai",
			modelId: "gpt-5",
			maxIterations: 4,
		});
		expect(
			resolveStageRuntimeConfig(base, spec, {
				name: "critique",
				prompt: "p",
				providerId: "google",
				modelId: "gemini-2.5-pro",
				maxIterations: 2,
			}),
		).toMatchObject({
			providerId: "google",
			modelId: "gemini-2.5-pro",
			maxIterations: 2,
		});
	});

	it("falls back to the parent session when neither sets a value", () => {
		expect(
			resolveStageRuntimeConfig(
				base,
				{ name: "review", systemPrompt: "p" },
				{ name: "scan", prompt: "p" },
			),
		).toMatchObject(base);
	});
});

describe("runAgentPipeline", () => {
	it("hands each stage the previous stage's answer and returns the last", async () => {
		const runners = [fakeRunner("scan output"), fakeRunner("critique output")];
		const contexts: Array<{ stage: string; index: number; count: number }> = [];
		const result = await runAgentPipeline(pipelineSpec, "the task", {
			createStageAgent: (context) => {
				contexts.push({
					stage: context.stage.name,
					index: context.stageIndex,
					count: context.stageCount,
				});
				return runners[context.stageIndex];
			},
		});

		expect(contexts).toEqual([
			{ stage: "scan", index: 0, count: 2 },
			{ stage: "critique", index: 1, count: 2 },
		]);
		expect(runners[0].run).toHaveBeenCalledWith("Scan the diff.\n\nthe task");
		expect(runners[1].run).toHaveBeenCalledWith(
			"Critique this review:\nscan output",
		);
		expect(result.text).toBe("critique output");
		expect(result.stages.map((stage) => stage.name)).toEqual([
			"scan",
			"critique",
		]);
		expect(result.stages[0].text).toBe("scan output");
		expect(result.iterations).toBe(2);
		expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
	});

	it("stops at the failing stage with an AgentPipelineError carrying what ran", async () => {
		const scan = fakeRunner("scan output");
		const critique: AgentStageRunner = {
			run: async () => {
				throw new Error("model unavailable");
			},
		};
		const error = await runAgentPipeline(pipelineSpec, "the task", {
			createStageAgent: (context) =>
				context.stageIndex === 0 ? scan : critique,
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AgentPipelineError);
		const pipelineError = error as AgentPipelineError;
		expect(pipelineError.message).toContain('failed at stage "critique"');
		expect(pipelineError.message).toContain("model unavailable");
		expect(pipelineError.stage).toBe("critique");
		expect(pipelineError.stages.map((stage) => stage.name)).toEqual([
			"scan",
			"critique",
		]);
		expect(pipelineError.stages[1].error).toBe("model unavailable");
	});

	it("hands the next stage the error when the failing stage opts in", async () => {
		const spec: AgentSpec = {
			name: "review",
			systemPrompt: "p",
			stages: [
				{ name: "scan", prompt: "Scan.", continueOnError: true },
				{ name: "verdict", prompt: "Verdict on:\n{{input}}" },
			],
		};
		const verdict = fakeRunner("verdict output");
		const result = await runAgentPipeline(spec, "the task", {
			createStageAgent: (context) =>
				context.stageIndex === 0
					? {
							run: async () => {
								throw new Error("tool crashed");
							},
						}
					: verdict,
		});

		expect(verdict.run).toHaveBeenCalledWith(
			'Verdict on:\nStage "scan" failed: tool crashed',
		);
		expect(result.stages[0].error).toBe("tool crashed");
		expect(result.text).toBe("verdict output");
	});

	it("reports stage start and end with the tool calls each stage made", async () => {
		const events: string[] = [];
		const result = await runAgentPipeline(pipelineSpec, "the task", {
			createStageAgent: (context) => ({
				run: async () => fakeResult(`${context.stage.name} out`, 10, 5, 3),
			}),
			onStageStart: (context) =>
				events.push(
					`start ${context.stageIndex + 1}/${context.stageCount} ${context.stage.name}`,
				),
			onStageEnd: (context, stageResult) =>
				events.push(`end ${context.stage.name} tools=${stageResult.toolCalls}`),
		});

		expect(events).toEqual([
			"start 1/2 scan",
			"end scan tools=3",
			"start 2/2 critique",
			"end critique tools=3",
		]);
		expect(result.stages.map((stage) => stage.toolCalls)).toEqual([3, 3]);
	});

	it("refuses a spec with no stages instead of reporting an empty success", async () => {
		await expect(
			runAgentPipeline({ name: "review", systemPrompt: "p" }, "the task", {
				createStageAgent: () => fakeRunner("x"),
			}),
		).rejects.toThrow('Agent "review" has no stages to run.');
	});
});

describe("buildStageNoticeEvent", () => {
	const scan: AgentStageSpec = { name: "scan", prompt: "{{input}}" };
	const critique: AgentStageSpec = { name: "critique", prompt: "{{input}}" };
	const spec: AgentSpec = {
		name: "review",
		systemPrompt: "p",
		stages: [scan, critique],
	};

	it("announces the stage on the stage agent's own id", () => {
		const event = buildStageNoticeEvent(
			{ spec, stage: critique, stageIndex: 1, stageCount: 2 },
			{
				agentId: "agent-stage-2",
				conversationId: "conv-1",
				parentAgentId: "agent-lead",
			},
		);

		expect(event).toMatchObject({
			type: "notice",
			noticeType: "status",
			displayRole: "status",
			message: "Stage 2/2 · critique",
			agentId: "agent-stage-2",
			conversationId: "conv-1",
			parentAgentId: "agent-lead",
		});
		expect(event.metadata).toEqual({
			stage: "critique",
			stageIndex: 1,
			stageCount: 2,
			agentName: "review",
		});
	});

	it("names the delegating tool call when the host knows it", () => {
		const event = buildStageNoticeEvent(
			{ spec, stage: scan, stageIndex: 0, stageCount: 1 },
			{
				agentId: "agent-stage-1",
				parentAgentId: "agent-lead",
				toolCallId: "call-1",
			},
		);

		expect(event.metadata).toMatchObject({
			stage: "scan",
			toolCallId: "call-1",
		});
	});
});

describe("createPipelineProgressObservers", () => {
	const scan: AgentStageSpec = { name: "scan", prompt: "{{input}}" };
	const critique: AgentStageSpec = { name: "critique", prompt: "{{input}}" };
	const spec: AgentSpec = {
		name: "review",
		systemPrompt: "p",
		stages: [scan, critique],
	};
	const stageResult = (name: string, toolCalls: number) => ({
		name,
		prompt: "p",
		text: `${name} text`,
		iterations: 1,
		toolCalls,
		finishReason: "completed" as const,
		usage: { inputTokens: 10, outputTokens: 4 },
	});

	it("reports the stage in flight, then the running totals", () => {
		const updates: unknown[] = [];
		const observers = createPipelineProgressObservers({
			agentId: "lead",
			iteration: 1,
			emitUpdate: (update) => updates.push(update),
		});

		const first = { spec, stage: scan, stageIndex: 0, stageCount: 2 };
		observers.onStageStart(first);
		observers.onStageEnd(first, stageResult("scan", 3));
		const second = { spec, stage: critique, stageIndex: 1, stageCount: 2 };
		observers.onStageStart(second);

		expect(updates).toEqual([
			{
				toolCalls: 0,
				inputTokens: 0,
				outputTokens: 0,
				latestToolCall: "Stage 1/2 · scan",
			},
			{ toolCalls: 3, inputTokens: 10, outputTokens: 4 },
			{
				toolCalls: 3,
				inputTokens: 10,
				outputTokens: 4,
				latestToolCall: "Stage 2/2 · critique",
			},
		]);
	});

	it("stays quiet when the host gives it nowhere to report", () => {
		const observers = createPipelineProgressObservers({
			agentId: "lead",
			iteration: 1,
		});
		const stage = { spec, stage: scan, stageIndex: 0, stageCount: 2 };

		expect(() => {
			observers.onStageStart(stage);
			observers.onStageEnd(stage, stageResult("scan", 1));
		}).not.toThrow();
	});
});

describe("pipelineStageLabel", () => {
	it("numbers the stage the way the notice does", () => {
		const spec: AgentSpec = {
			name: "review",
			systemPrompt: "p",
			stages: [{ name: "verdict", prompt: "{{input}}" }],
		};
		expect(
			pipelineStageLabel({
				spec,
				stage: spec.stages?.[0] ?? { name: "", prompt: "" },
				stageIndex: 2,
				stageCount: 4,
			}),
		).toBe("Stage 3/4 · verdict");
	});
});
