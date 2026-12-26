import type { AgentConfig, AgentEvent } from "@cline/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDelegatedAgentConfigProvider } from "./delegated-agent";
import {
	createUxVerifierTool,
	UX_VERIFIER_INSTRUCTIONS,
} from "./ux-verification";

type AgentExtension = NonNullable<AgentConfig["extensions"]>[number];

const runMock = vi.fn();
const getAgentIdMock = vi.fn(() => "sub-agent-1");
const getConversationIdMock = vi.fn(() => "conv-sub-1");
const agentConstructorSpy = vi.fn();

vi.mock("../../../runtime/orchestration/session-runtime-orchestrator", () => {
	return {
		SessionRuntime: class MockSessionRuntime {
			constructor(config: unknown) {
				agentConstructorSpy(config);
			}

			getAgentId(): string {
				return getAgentIdMock();
			}

			getConversationId(): string {
				return getConversationIdMock();
			}

			subscribeEvents(): () => void {
				return () => {};
			}

			async run(input: string): Promise<unknown> {
				return runMock(input);
			}
		},
	};
});

describe("createSpawnAgentTool", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("runs UX verification through the existing child runtime and lifecycle", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		const input = {
			task: "Check http://localhost:3000 with the existing browser",
			checklist: [
				{ id: "dialog", steps: ["Click Open"], expected: "Dialog is visible" },
			],
		};
		const observations = JSON.stringify({
			subtitle: "Local browser",
			checks: [
				{
					id: "dialog",
					title: "Dialog opens",
					subtitle: "Modal is visible",
					status: "passed",
					screenshotPath: "/tmp/dialog.png",
				},
			],
		});
		runMock.mockResolvedValue({
			text: observations,
			iterations: 2,
			finishReason: "completed",
			usage: { inputTokens: 11, outputTokens: 7 },
		});
		const onSubAgentStart = vi.fn();
		const onSubAgentEnd = vi.fn();
		const controller = new AbortController();
		const spawn = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			onSubAgentStart,
			onSubAgentEnd,
		});
		const result = await createUxVerifierTool(spawn).execute(input, {
			agentId: "lead",
			iteration: 1,
			signal: controller.signal,
		});
		expect(result).toMatchObject({
			text: observations,
			usage: { inputTokens: 11, outputTokens: 7 },
		});
		expect(runMock).toHaveBeenCalledWith(JSON.stringify(input));
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				systemPrompt: UX_VERIFIER_INSTRUCTIONS,
				parentAgentId: "lead",
				abortSignal: controller.signal,
			}),
		);
		expect(onSubAgentStart).toHaveBeenCalledOnce();
		expect(onSubAgentEnd).toHaveBeenCalledWith(
			expect.objectContaining({ result }),
		);
	});

	it("creates a sub-agent, forwards callbacks, and returns normalized output", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "sub-agent result",
			iterations: 2,
			finishReason: "completed",
			usage: { inputTokens: 11, outputTokens: 7 },
		});

		const onSubAgentStart = vi.fn();
		const onSubAgentEnd = vi.fn();
		const createSubAgentTools = vi.fn().mockResolvedValue([]);
		const extensions = [
			{
				name: "sample-ext",
				manifest: { capabilities: ["hooks"] },
				hooks: { onEvent: vi.fn() },
			} as AgentExtension,
		];

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
				extensions,
			}),
			defaultMaxIterations: 4,
			createSubAgentTools,
			onSubAgentStart,
			onSubAgentEnd,
		});

		const output = await tool.execute(
			{
				systemPrompt: "You are focused",
				task: "Do delegated work",
			},
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 3,
			},
		);

		expect(createSubAgentTools).toHaveBeenCalledTimes(1);
		expect(runMock).toHaveBeenCalledWith("Do delegated work");
		expect(onSubAgentStart).toHaveBeenCalledTimes(1);
		expect(onSubAgentEnd).toHaveBeenCalledTimes(1);
		expect(output).toEqual({
			text: "sub-agent result",
			iterations: 2,
			finishReason: "completed",
			usage: {
				inputTokens: 11,
				outputTokens: 7,
			},
		});
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				parentAgentId: "parent-1",
				maxIterations: 4,
				extensions,
			}),
		);
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.not.objectContaining({
				prepareTurn: expect.anything(),
			}),
		);
	});

	it("passes extension hooks through delegated config", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "sub-agent result",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const extensions = [
			{
				name: "before-start-ext",
				manifest: {
					capabilities: ["hooks"],
				},
				hooks: { beforeModel: vi.fn() },
			} as AgentExtension,
		];

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
				extensions,
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "You are focused",
				task: "Do delegated work",
			},
			{
				agentId: "parent-1",
				conversationId: "conv-parent",
				iteration: 3,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				extensions,
			}),
		);
	});

	it("propagates sub-agent errors and still reports onSubAgentEnd", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockRejectedValue(new Error("sub-agent failed"));
		const onSubAgentEnd = vi.fn();

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			onSubAgentEnd,
		});

		await expect(
			tool.execute(
				{
					systemPrompt: "System",
					task: "Fail task",
				},
				{
					agentId: "parent-2",
					conversationId: "conv-parent",
					iteration: 1,
				},
			),
		).rejects.toThrow("sub-agent failed");

		expect(onSubAgentEnd).toHaveBeenCalledTimes(1);
		expect(onSubAgentEnd).toHaveBeenCalledWith(
			expect.objectContaining({
				parentAgentId: "parent-2",
				error: expect.any(Error),
			}),
		);
	});

	it("runs inline stages in order, each given the previous stage's answer", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		getAgentIdMock
			.mockReturnValueOnce("stage-agent-1")
			.mockReturnValueOnce("stage-agent-2");
		getConversationIdMock
			.mockReturnValueOnce("conv-stage-1")
			.mockReturnValueOnce("conv-stage-2");
		runMock
			.mockResolvedValueOnce({
				text: "scan findings",
				iterations: 2,
				finishReason: "completed",
				toolCalls: [],
				usage: { inputTokens: 10, outputTokens: 4 },
			})
			.mockResolvedValueOnce({
				text: "verdict",
				iterations: 1,
				finishReason: "completed",
				toolCalls: [],
				usage: { inputTokens: 20, outputTokens: 5 },
			});

		const onSubAgentStart = vi.fn();
		const onSubAgentEnd = vi.fn();
		const events: AgentEvent[] = [];
		const emitUpdate = vi.fn();
		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			defaultMaxIterations: 4,
			subAgentTools: [],
			onSubAgentStart,
			onSubAgentEnd,
			onSubAgentEvent: (event) => events.push(event),
		});

		const output = await tool.execute(
			{
				systemPrompt: "You review code",
				task: "check auth",
				stages: [
					{ name: "scan", prompt: "Scan for problems in: {{input}}" },
					{ name: "critique", prompt: "Critique this: {{input}}" },
				],
			},
			{
				agentId: "parent-pipeline",
				conversationId: "conv-parent",
				iteration: 1,
				toolCallId: "call-pipeline",
				emitUpdate,
			},
		);

		expect(runMock.mock.calls).toEqual([
			["Scan for problems in: check auth"],
			["Critique this: scan findings"],
		]);
		expect(output).toEqual({
			text: "verdict",
			iterations: 3,
			finishReason: "completed",
			usage: { inputTokens: 30, outputTokens: 9 },
		});

		// One subagent instance per stage, each announced before it runs.
		expect(onSubAgentStart.mock.calls).toEqual([
			[
				expect.objectContaining({
					subAgentId: "stage-agent-1",
					conversationId: "conv-stage-1",
					parentAgentId: "parent-pipeline",
				}),
			],
			[
				expect.objectContaining({
					subAgentId: "stage-agent-2",
					conversationId: "conv-stage-2",
					parentAgentId: "parent-pipeline",
				}),
			],
		]);
		expect(onSubAgentEnd.mock.calls).toEqual([
			[
				expect.objectContaining({
					subAgentId: "stage-agent-1",
					result: expect.objectContaining({ text: "scan findings" }),
				}),
			],
			[
				expect.objectContaining({
					subAgentId: "stage-agent-2",
					result: expect.objectContaining({ text: "verdict" }),
				}),
			],
		]);

		// Each stage announces itself on its own agent id, naming the tool call.
		expect(events).toEqual([
			expect.objectContaining({
				type: "notice",
				message: "Stage 1/2 · scan",
				agentId: "stage-agent-1",
				metadata: expect.objectContaining({
					stage: "scan",
					stageIndex: 0,
					stageCount: 2,
					toolCallId: "call-pipeline",
				}),
			}),
			expect.objectContaining({
				type: "notice",
				message: "Stage 2/2 · critique",
				agentId: "stage-agent-2",
			}),
		]);

		// The parent row follows the stage in flight, then the running totals.
		expect(emitUpdate.mock.calls).toEqual([
			[
				{
					toolCalls: 0,
					inputTokens: 0,
					outputTokens: 0,
					latestToolCall: "Stage 1/2 · scan",
				},
			],
			[{ toolCalls: 0, inputTokens: 10, outputTokens: 4 }],
			[
				{
					toolCalls: 0,
					inputTokens: 10,
					outputTokens: 4,
					latestToolCall: "Stage 2/2 · critique",
				},
			],
			[{ toolCalls: 0, inputTokens: 30, outputTokens: 9 }],
		]);
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				systemPrompt: "You review code",
				maxIterations: 4,
			}),
		);
	});

	it("stops at the failing stage and reports it per stage", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockRejectedValueOnce(new Error("model unavailable"));
		const onSubAgentEnd = vi.fn();
		const onSubAgentStart = vi.fn();
		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			onSubAgentStart,
			onSubAgentEnd,
		});

		await expect(
			tool.execute(
				{
					systemPrompt: "You review code",
					task: "check auth",
					stages: [
						{ name: "scan", prompt: "Scan: {{input}}" },
						{ name: "critique", prompt: "Critique: {{input}}" },
					],
				},
				{ agentId: "parent-fail", conversationId: "conv-parent", iteration: 1 },
			),
		).rejects.toThrow('failed at stage "scan"');

		expect(runMock).toHaveBeenCalledTimes(1);
		expect(onSubAgentStart).toHaveBeenCalledTimes(1);
		expect(onSubAgentEnd).toHaveBeenCalledTimes(1);
		expect(onSubAgentEnd).toHaveBeenCalledWith(
			expect.objectContaining({
				parentAgentId: "parent-fail",
				error: expect.any(Error),
			}),
		);
	});

	it("treats an empty stages list as a single pass", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "single pass",
			iterations: 1,
			finishReason: "completed",
			toolCalls: [],
			usage: { inputTokens: 1, outputTokens: 1 },
		});
		const onSubAgentStart = vi.fn();
		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
			onSubAgentStart,
		});

		const output = await tool.execute(
			{
				systemPrompt: "System",
				task: "Do task",
				stages: [],
			},
			{ agentId: "parent-empty", conversationId: "conv-parent", iteration: 1 },
		);

		expect(runMock).toHaveBeenCalledTimes(1);
		expect(runMock).toHaveBeenCalledWith("Do task");
		expect(onSubAgentStart).toHaveBeenCalledTimes(1);
		expect(output.text).toBe("single pass");
	});

	it("leaves maxIterations unset when neither input nor default is provided", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "sub-agent result",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "anthropic",
				modelId: "mock-model",
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "System",
				task: "Do task",
			},
			{
				agentId: "parent-3",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				maxIterations: undefined,
			}),
		);
	});

	it("appends workspace metadata for cline sub-agents when missing", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "ok",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const workspaceMetadata = `# Workspace Configuration
{
  "workspaces": {
    "/repo/demo": {
      "hint": "demo"
    }
  }
}`;

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "cline",
				modelId: "anthropic/claude-sonnet-4.6",
				cwd: "/repo/demo",
				workspaceMetadata,
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "You are a specialist teammate.",
				task: "Investigate module boundaries",
			},
			{
				agentId: "parent-4",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				systemPrompt: expect.stringContaining(workspaceMetadata),
			}),
		);
	});

	it("does not duplicate workspace metadata for cline sub-agents", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "ok",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const inputSystemPrompt = `You are a specialist teammate.

# Workspace Configuration
{
  "workspaces": {
    "/repo/demo": {
      "hint": "demo"
    }
  }
}`;

		const tool = createSpawnAgentTool({
			configProvider: createDelegatedAgentConfigProvider({
				providerId: "cline",
				modelId: "anthropic/claude-sonnet-4.6",
				cwd: "/repo/demo",
				workspaceMetadata: "# Workspace Configuration\n{}",
			}),
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: inputSystemPrompt,
				task: "Investigate module boundaries",
			},
			{
				agentId: "parent-5",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				systemPrompt: inputSystemPrompt,
			}),
		);
	});

	it("resolves connection settings lazily at execution time", async () => {
		const { createSpawnAgentTool } = await import("./spawn-agent-tool.js");
		runMock.mockResolvedValue({
			text: "ok",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});

		const configProvider = createDelegatedAgentConfigProvider({
			providerId: "cline",
			modelId: "stale-model",
			apiKey: "oauth-access-old",
			temperature: 0.3,
		});
		const updateConnectionDefaults = vi.spyOn(
			configProvider,
			"updateConnectionDefaults",
		);
		configProvider.updateConnectionDefaults({
			apiKey: "oauth-access-new",
			modelId: "updated-model",
		});

		const tool = createSpawnAgentTool({
			configProvider,
			subAgentTools: [],
		});

		await tool.execute(
			{
				systemPrompt: "System",
				task: "Do task",
			},
			{
				agentId: "parent-6",
				conversationId: "conv-parent",
				iteration: 1,
			},
		);

		expect(updateConnectionDefaults).toHaveBeenCalledTimes(1);
		expect(agentConstructorSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "oauth-access-new",
				modelId: "updated-model",
				temperature: 0.3,
			}),
		);
	});
});
