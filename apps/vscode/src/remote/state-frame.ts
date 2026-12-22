import type { GrpcResponse } from "@/shared/ExtensionMessage"

/**
 * Keys inside `apiConfiguration` that must never leave the host on a remote
 * frame.
 *
 * `ExtensionState.apiConfiguration` is built by
 * `StateManager.constructApiConfigurationFromCache()`, which spreads every
 * `SecretKeys` entry (provider API keys, OAuth blobs, account ids) into it, and
 * the bridge forwards state snapshots verbatim apart from the transcript. Without
 * this filter a paired device would receive the host's provider credentials on
 * every state push.
 *
 * Matched by name so a newly added secret key is covered without editing this
 * file. Over-redaction is harmless: the remote UI only reads the model id and
 * provider from the configuration.
 */
const SECRET_CONFIG_KEY_PATTERN =
	/(api[_-]?key|access[_-]?key|secret|token|password|credential|nonce|account[_-]?id|client[_-]?id)/i

/**
 * Removes secret-bearing keys from `state.apiConfiguration` in place.
 * Returns how many keys were removed.
 */
export function redactSecretConfigKeys(state: Record<string, unknown>): number {
	const config = state.apiConfiguration
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		return 0
	}
	const record = config as Record<string, unknown>
	let removed = 0
	for (const key of Object.keys(record)) {
		if (SECRET_CONFIG_KEY_PATTERN.test(key)) {
			delete record[key]
			removed++
		}
	}
	return removed
}

/**
 * Keeps only the conversations shared with remote devices in `state.openTasks`.
 *
 * Each tab has its own remote-control switch; a paired device must not even see
 * the tabs that are not shared (their titles are prompts from the host's other
 * conversations). Returns true when the list changed.
 */
export function filterSharedTabs(state: Record<string, unknown>): boolean {
	const tabs = state.openTasks
	if (!Array.isArray(tabs)) {
		return false
	}
	const shared = tabs.filter((tab) => !!tab && typeof tab === "object" && (tab as { remote?: unknown }).remote === true)
	if (shared.length === tabs.length) {
		return false
	}
	state.openTasks = shared
	return true
}

/**
 * Keeps only the conversations shared with remote devices in `state.taskHistory`.
 *
 * History rows carry the task's prompt as their title, so an unshared
 * conversation's title must not reach a paired device — and the history list it
 * renders is the same list the task view shows (see hasNothingShared in
 * remote-ui). A host that does not send `openTasks` predates the per-conversation
 * switch, so its frame is left alone. Returns true when the list changed.
 */
export function filterSharedHistory(state: Record<string, unknown>): boolean {
	const sharedIds = sharedConversationIds(state)
	if (!sharedIds) {
		return false
	}
	const history = state.taskHistory
	if (!Array.isArray(history)) {
		return false
	}
	const kept = history.filter((item) => {
		const id = item && typeof item === "object" ? (item as { id?: unknown }).id : undefined
		return typeof id === "string" && sharedIds.has(id)
	})
	if (kept.length === history.length) {
		return false
	}
	state.taskHistory = kept
	return true
}

/** Fields of a state frame that describe the focused conversation. */
const FOCUSED_CONVERSATION_KEYS = [
	"currentTaskItem",
	"turnState",
	"queuedPrompts",
	"subagentRuns",
	"backgroundCommandRunning",
	"backgroundCommandTaskId",
	"foregroundCommandRunning",
	"lastCompletedCommandTs",
	"checkpointRestoreInput",
	"currentCloudTask",
] as const

/**
 * Whether the focused conversation is shared with remote devices, or undefined
 * when the frame carries no `openTasks` (a host that predates the per-conversation
 * switch, whose frames are forwarded as they are).
 *
 * `openTasks` is the only place a frame says which conversations are shared and
 * which one is focused, so every focused-conversation filter reads it.
 */
export function focusedConversationShared(state: Record<string, unknown>): boolean | undefined {
	const tabs = state.openTasks
	if (!Array.isArray(tabs)) {
		return undefined
	}
	return tabs.some((tab) => {
		const entry = tab as { focused?: unknown; remote?: unknown } | undefined
		return entry?.focused === true && entry.remote === true
	})
}

/**
 * Drops the focused conversation's own state when that conversation is not
 * shared with remote devices.
 *
 * `openTasks` says which conversations are shared and which one is focused; the
 * rest of the state frame (`currentTaskItem`, `turnState`, `queuedPrompts`, …)
 * describes that focused conversation, so leaving it in would hand a paired
 * device the prompt and live state of a conversation the user did not share.
 * Returns true when something was removed.
 */
export function hideUnsharedFocusedConversation(state: Record<string, unknown>): boolean {
	if (focusedConversationShared(state) !== false) {
		return false
	}
	let removed = false
	for (const key of FOCUSED_CONVERSATION_KEYS) {
		if (key in state) {
			delete state[key]
			removed = true
		}
	}
	return removed
}

/**
 * Ids of the conversations shared with remote devices, or undefined when the
 * frame carries no `openTasks` (a host that predates the per-conversation
 * switch, whose frames are forwarded as they are).
 */
function sharedConversationIds(state: Record<string, unknown>): Set<string> | undefined {
	const tabs = state.openTasks
	if (!Array.isArray(tabs)) {
		return undefined
	}
	const ids = new Set<string>()
	for (const tab of tabs) {
		const entry = tab as { id?: unknown; remote?: unknown } | undefined
		if (entry?.remote === true && typeof entry.id === "string") {
			ids.add(entry.id)
		}
	}
	return ids
}

/**
 * Defence-in-depth for remote clients: strip an inline transcript
 * (`clineMessages`) from any `State` frame before it is forwarded over the
 * bridge, remove provider secrets from `apiConfiguration`, hide the task tabs
 * that are not shared with remote devices — and the history rows and focused
 * conversation state that belong to them (with its transcript count, which is
 * zeroed while the focused conversation is not shared) — and set the envelope
 * flags (`messagesOmitted` / `messageCount` / `messagesEpoch`) so the remote UI
 * always fetches the transcript through `StateService.getTaskMessages`.
 *
 * The host already omits the transcript when it would exceed the inline budget
 * (see src/core/controller/state/state-envelope.ts), so in the common case this
 * is a no-op apart from secret redaction. It exists so that a remote device can
 * never be handed a multi-megabyte transcript frame (which would both burn
 * bridge bandwidth and defeat the remote UI's incremental sync), even if some
 * code path builds a state snapshot without the budget.
 *
 * Returns the original response untouched when the frame is not a `State`
 * frame, when the transcript is already omitted and there is nothing to redact.
 */
export function sanitizeStateFrame(response: GrpcResponse): GrpcResponse {
	const message = response.message as Record<string, unknown> | undefined
	if (!message || typeof message !== "object") {
		return response
	}
	const rawJson = message.stateJson
	if (typeof rawJson !== "string") {
		return response
	}

	let state: Record<string, unknown>
	try {
		state = JSON.parse(rawJson)
	} catch {
		return response
	}
	if (!state || typeof state !== "object" || Array.isArray(state)) {
		return response
	}

	const removedSecrets = redactSecretConfigKeys(state)
	// Order matters: the history and focused-conversation filters read the tabs'
	// `remote` flags, so they run before the tab list itself is filtered.
	const focusedShared = focusedConversationShared(state)
	const filteredHistory = filterSharedHistory(state)
	const hiddenFocused = hideUnsharedFocusedConversation(state)
	const removedTabs = filterSharedTabs(state)
	const changed = removedSecrets > 0 || filteredHistory || hiddenFocused || removedTabs || focusedShared === false
	const epoch = toFiniteNumber(message.messagesEpoch) ?? toFiniteNumber(state.epoch) ?? 0

	// Transcript already omitted by the host: only re-serialize when we redacted
	// something, otherwise forward the frame untouched (no parse/stringify cost).
	if (message.messagesOmitted === true || state.messagesOmitted === true) {
		if (!changed && message.messagesOmitted === true) {
			return response
		}
		// The envelope and the state JSON can disagree (one may carry a stale 0);
		// the larger count is the useful one for the remote UI's completeness guard.
		// An unshared focused conversation reports 0: even its length is its own.
		const envelopeCount = toFiniteNumber(message.messageCount) ?? 0
		const stateCount = toFiniteNumber(state.messageCount) ?? 0
		const messageCount = focusedShared === false ? 0 : Math.max(envelopeCount, stateCount)
		state.messagesOmitted = true
		state.messageCount = messageCount
		return {
			...response,
			message: {
				...message,
				stateJson: JSON.stringify(state),
				messagesOmitted: true,
				messageCount,
				messagesEpoch: epoch,
			},
		}
	}

	const inlineMessages = Array.isArray(state.clineMessages) ? state.clineMessages : []
	const messageCount = focusedShared === false ? 0 : inlineMessages.length
	state.clineMessages = []
	state.messagesOmitted = true
	state.messageCount = messageCount
	return {
		...response,
		message: {
			...message,
			stateJson: JSON.stringify(state),
			messagesOmitted: true,
			messageCount,
			messagesEpoch: epoch,
		},
	}
}

function toFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
