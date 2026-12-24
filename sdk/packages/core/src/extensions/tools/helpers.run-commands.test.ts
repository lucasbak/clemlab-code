import { zodToJsonSchema } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	extractRunCommandsDescription,
	normalizeRunCommandsInput,
} from "./helpers";
import { RunCommandsInputSchema } from "./schemas";

describe("normalizeRunCommandsInput", () => {
	it("accepts the documented shapes", () => {
		expect(normalizeRunCommandsInput({ commands: ["ls", "pwd"] })).toEqual([
			"ls",
			"pwd",
		]);
		expect(normalizeRunCommandsInput({ commands: "ls" })).toEqual(["ls"]);
		expect(normalizeRunCommandsInput(["ls"])).toEqual(["ls"]);
		expect(normalizeRunCommandsInput("ls")).toEqual(["ls"]);
		expect(normalizeRunCommandsInput({ command: "ls" })).toEqual(["ls"]);
		expect(
			normalizeRunCommandsInput({ command: "git", args: ["status"] }),
		).toEqual([{ command: "git", args: ["status"] }]);
	});

	it("keeps the model's description out of the command list", () => {
		expect(
			normalizeRunCommandsInput({
				commands: ["ls"],
				description: "List the workspace files",
			}),
		).toEqual(["ls"]);
		expect(
			normalizeRunCommandsInput({
				command: "git",
				args: ["status"],
				description: "Check the working tree",
			}),
		).toEqual([{ command: "git", args: ["status"] }]);
	});

	it.each([
		{ label: "an object with an empty commands list", input: { commands: [] } },
		{ label: "a bare empty list", input: [] },
	])("rejects $label instead of reporting an empty success", ({ input }) => {
		expect(() => normalizeRunCommandsInput(input)).toThrow(
			"run_commands requires at least one command",
		);
	});
});

describe("RunCommandsInputSchema", () => {
	it("advertises the command list as non-empty", () => {
		const schema = zodToJsonSchema(RunCommandsInputSchema) as {
			properties: { commands: { minItems?: number } };
		};
		expect(schema.properties.commands.minItems).toBe(1);
	});

	it("accepts the model's one-sentence description as an optional field", () => {
		const schema = zodToJsonSchema(RunCommandsInputSchema) as {
			properties: Record<string, { type?: string; description?: string }>;
			required?: string[];
		};
		expect(schema.properties.description?.type).toBe("string");
		expect(schema.properties.description?.description).toContain(
			"what the command does and why",
		);
		expect(schema.required).toEqual(["commands"]);
	});
});

describe("extractRunCommandsDescription", () => {
	it("reads the description from a validated object or a raw JSON string", () => {
		expect(
			extractRunCommandsDescription({
				commands: ["ls"],
				description: "  List the workspace files  ",
			}),
		).toBe("List the workspace files");
		expect(
			extractRunCommandsDescription(
				JSON.stringify({
					commands: ["ls"],
					description: "List the workspace files",
				}),
			),
		).toBe("List the workspace files");
	});

	it("is undefined when the model sent none or a blank one", () => {
		expect(extractRunCommandsDescription({ commands: ["ls"] })).toBeUndefined();
		expect(
			extractRunCommandsDescription({ commands: ["ls"], description: "   " }),
		).toBeUndefined();
		expect(extractRunCommandsDescription("ls")).toBeUndefined();
		expect(extractRunCommandsDescription(["ls"])).toBeUndefined();
		expect(extractRunCommandsDescription(undefined)).toBeUndefined();
	});
});
