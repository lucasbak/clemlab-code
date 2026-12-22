// Per-conversation settings overlays: each open conversation owns the settings
// it overrides (model, mode, auto-approval, …). The overlay of the focused task
// shadows global settings in getGlobalSettingsKey(), a session's config is built
// against its own task's overlay, and switching tabs swaps which overlay the UI
// state reads — so one conversation's choices never leak into another.
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// In-memory stand-in for ~/.cline/tasks/<taskId>/settings.json.
const disk = vi.hoisted(() => ({ files: new Map<string, Record<string, unknown>>() }))

vi.mock("@/services/logging/distinctId", () => ({
	initializeDistinctId: vi.fn(async () => undefined),
}))
vi.mock("@/core/storage/disk", () => ({
	readTaskSettingsFromStorage: vi.fn(async (taskId: string) => ({ ...(disk.files.get(taskId) ?? {}) })),
	writeTaskSettingsToStorage: vi.fn(async (taskId: string, settings: Record<string, unknown>) => {
		disk.files.set(taskId, { ...(disk.files.get(taskId) ?? {}), ...settings })
	}),
}))

import { StateManager } from "@/core/storage/StateManager"
import { createStorageContext } from "@/shared/storage/storage-context"

describe("StateManager — per-conversation settings overlays", () => {
	let clineDir: string
	let stateManager: StateManager

	beforeAll(async () => {
		clineDir = await fs.mkdtemp(path.join(os.tmpdir(), "cline-task-overlay-"))
		await StateManager.initialize(createStorageContext({ clineDir, workspacePath: clineDir }))
		stateManager = StateManager.get()
	})

	beforeEach(async () => {
		await stateManager.clearTaskSettings()
		disk.files.clear()
		stateManager.setGlobalState("actModeApiModelId", "global-model")
		stateManager.setGlobalState("mode", "act")
	})

	afterAll(async () => {
		await stateManager.clearTaskSettings()
		await fs.rm(clineDir, { recursive: true, force: true })
	})

	it("keeps each tab's model override out of the other tab", async () => {
		stateManager.setTaskSettings("tab-a", "actModeApiModelId", "model-a")

		await stateManager.focusTask("tab-a")
		expect(stateManager.getGlobalSettingsKey("actModeApiModelId")).toBe("model-a")
		expect(stateManager.getApiConfiguration().actModeApiModelId).toBe("model-a")

		// Focusing a tab with no overrides shows the global default, not tab A's.
		await stateManager.focusTask("tab-b")
		expect(stateManager.getGlobalSettingsKey("actModeApiModelId")).toBe("global-model")
		expect(stateManager.getApiConfiguration().actModeApiModelId).toBe("global-model")

		// Each conversation's own configuration is still resolvable while another
		// tab is focused (session rebuilds build against their own task id).
		expect(stateManager.getApiConfiguration("tab-a").actModeApiModelId).toBe("model-a")
		expect(stateManager.getApiConfiguration("tab-b").actModeApiModelId).toBe("global-model")

		// Switching back restores tab A's own choice.
		await stateManager.focusTask("tab-a")
		expect(stateManager.getGlobalSettingsKey("actModeApiModelId")).toBe("model-a")
	})

	it("keeps each tab's mode and other settings separate across focus switches", async () => {
		stateManager.setTaskSettings("tab-a", "mode", "plan")
		stateManager.setTaskSettings("tab-b", "mode", "act")
		stateManager.setTaskSettings("tab-b", "subagentsEnabled", false)

		await stateManager.focusTask("tab-a")
		expect(stateManager.getGlobalSettingsKey("mode")).toBe("plan")
		// tab-b turned sub-agents off; tab-a still sees the global default (on).
		expect(stateManager.getGlobalSettingsKey("subagentsEnabled")).toBe(true)

		await stateManager.focusTask("tab-b")
		expect(stateManager.getGlobalSettingsKey("mode")).toBe("act")
		expect(stateManager.getGlobalSettingsKey("subagentsEnabled")).toBe(false)

		expect(stateManager.getTaskSetting("tab-a", "mode")).toBe("plan")
	})

	it("unfocuses and drops only the closed conversation's overlay", async () => {
		stateManager.setTaskSettings("tab-a", "actModeApiModelId", "model-a")
		stateManager.setTaskSettings("tab-b", "actModeApiModelId", "model-b")
		await stateManager.focusTask("tab-a")

		await stateManager.clearTaskSettings("tab-a")

		expect(stateManager.getFocusedTaskId()).toBeUndefined()
		expect(stateManager.getGlobalSettingsKey("actModeApiModelId")).toBe("global-model")
		// The background tab keeps its own settings.
		expect(stateManager.getTaskSetting("tab-b", "actModeApiModelId")).toBe("model-b")
	})

	it("reloads a task's persisted settings when it is focused again", async () => {
		// The settings file is the only place the reopened task's overlay lives.
		disk.files.set("tab-c", { actModeApiModelId: "model-c", mode: "plan" })

		await stateManager.focusTask("tab-c")

		expect(stateManager.getGlobalSettingsKey("actModeApiModelId")).toBe("model-c")
		expect(stateManager.getGlobalSettingsKey("mode")).toBe("plan")
	})

	it("persists each conversation's overlay under its own task id", async () => {
		stateManager.setTaskSettings("tab-a", "actModeApiModelId", "model-a")
		stateManager.setTaskSettings("tab-b", "actModeApiModelId", "model-b")

		await stateManager.flushPendingState()

		expect(disk.files.get("tab-a")).toEqual({ actModeApiModelId: "model-a" })
		expect(disk.files.get("tab-b")).toEqual({ actModeApiModelId: "model-b" })
	})

	it("writes an API configuration to one conversation without touching the global default", async () => {
		const globalProvider = stateManager.getTaskSetting(undefined, "actModeApiProvider")

		stateManager.setApiConfigurationForTask("tab-a", { actModeApiModelId: "model-a", actModeApiProvider: "deepseek" })

		expect(stateManager.getTaskSetting("tab-a", "actModeApiModelId")).toBe("model-a")
		expect(stateManager.getTaskSetting("tab-a", "actModeApiProvider")).toBe("deepseek")
		// The default new conversations inherit is untouched.
		expect(stateManager.getTaskSetting(undefined, "actModeApiModelId")).toBe("global-model")
		expect(stateManager.getTaskSetting(undefined, "actModeApiProvider")).toBe(globalProvider)
	})
})
