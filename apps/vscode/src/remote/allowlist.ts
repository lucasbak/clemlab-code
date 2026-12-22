/**
 * Allowlist of RPCs a paired remote device may invoke.
 *
 * Deny-by-default: anything not listed here is rejected, so newly added upstream
 * RPCs are never exposed to remote devices by accident.
 *
 * Deliberately NOT allowed:
 *  - StateService.updateSettings / updateSettingsCli (carry provider API keys and model config)
 *  - StateService.updateAutoApprovalSettings, resetState, trustWorkspace, setWelcomeViewCompleted
 *  - every McpService, AccountService, CheckpointsService, FileService and WebService RPC
 *  - anything that opens editors, diffs, terminals or external UIs on the host
 *  - the history RPCs (getTaskHistory, toggleTaskFavorite, deleteTasksWithIds,
 *    deleteAllTaskHistory): they act on every conversation's metadata, not on one
 *    shared conversation. The remote UI renders the shared-only `taskHistory` the
 *    state frame carries (see state-frame.ts), so it needs none of them.
 */
const ALLOWED_RPCS: Readonly<Record<string, readonly string[]>> = {
	// getTaskMessages is the incremental transcript sync the remote UI uses instead of
	// receiving `clineMessages` inside every State snapshot (the bridge strips any inline
	// transcript from State frames; see state-frame.ts).
	"cline.StateService": ["subscribeToState", "getLatestState", "getTaskMessages", "getSubagentRun", "togglePlanActModeProto"],
	"cline.TaskService": [
		"newTask",
		"askResponse",
		"cancelTask",
		"cancelQueuedPrompt",
		"cancelBackgroundCommand",
		"proceedWhileRunningCommand",
		"clearTask",
		"showTaskWithId",
		"focusTask",
		"closeTask",
		"editMessageAndRegenerate",
		"taskFeedback",
	],
	"cline.UiService": ["subscribeToPartialMessage"],
}

/** Returns true when a paired remote device may call `service.method`. */
export function isRpcAllowed(service: string, method: string): boolean {
	const methods = ALLOWED_RPCS[service]
	return methods ? methods.includes(method) : false
}

/** Snapshot of the allowlist, for status output and tests. */
export function allowedRpcs(): Readonly<Record<string, readonly string[]>> {
	return ALLOWED_RPCS
}
