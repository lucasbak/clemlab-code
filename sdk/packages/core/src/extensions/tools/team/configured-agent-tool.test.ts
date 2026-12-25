import { describe, expect, it } from "vitest";
import {
	buildConfiguredAgentToolName,
	createConfiguredAgentTools,
	stageAsConfiguredAgent,
} from "./configured-agent-tool";

describe("configured agent tools", () => {
	it("builds stable subagent tool names", () => {
		expect(buildConfiguredAgentToolName("Code Reviewer")).toBe(
			"subagent_code_reviewer",
		);
		expect(buildConfiguredAgentToolName("___")).toBe("subagent_agent");
	});

	it("matches spawn_agent timeout and retry policy", () => {
		const [tool] = createConfiguredAgentTools({
			configProvider: {
				getRuntimeConfig: () => ({
					providerId: "anthropic",
					modelId: "claude-sonnet-4-6",
					apiKey: "key",
				}),
				getConnectionConfig: () => ({
					providerId: "anthropic",
					modelId: "claude-sonnet-4-6",
					apiKey: "key",
				}),
				updateConnectionDefaults: () => {},
			},
			agents: [
				{
					name: "code-reviewer",
					description: "Reviews code",
					systemPrompt: "You are a code reviewer.",
				},
			],
		});

		expect(tool?.name).toBe("subagent_code_reviewer");
		expect(tool?.executionMode).toBe("parallel");
		expect(tool?.timeoutMs).toBe(300000);
		expect(tool?.retryable).toBe(false);
	});

	it("gives a stage its own tools and model, falling back to the spec's", () => {
		const spec = {
			name: "review",
			description: "Reviews code",
			systemPrompt: "You are a code reviewer.",
			tools: ["read_file"],
			skills: ["review-pr"],
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			maxIterations: 5,
		};

		expect(
			stageAsConfiguredAgent(spec, {
				name: "scan",
				prompt: "Scan.",
				tools: ["search_codebase"],
				modelId: "claude-haiku-4-5",
				maxIterations: 2,
			}),
		).toMatchObject({
			tools: ["search_codebase"],
			skills: ["review-pr"],
			providerId: "anthropic",
			modelId: "claude-haiku-4-5",
			maxIterations: 2,
		});
		expect(
			stageAsConfiguredAgent(spec, { name: "verdict", prompt: "Verdict." }),
		).toMatchObject({
			tools: ["read_file"],
			modelId: "claude-sonnet-4-6",
			maxIterations: 5,
		});
	});
});
