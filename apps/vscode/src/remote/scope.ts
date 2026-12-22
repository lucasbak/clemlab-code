/**
 * Which conversation a paired remote device's RPC acts on.
 *
 * The remote-control switch is per conversation: a paired device may only drive
 * (and read the transcript of) a conversation whose switch is on. The allowlist
 * (`allowlist.ts`) says *which* RPCs exist for remote devices at all; this says
 * *whose* conversation each one touches, so the bridge can refuse the ones aimed
 * at a conversation that was not shared.
 */
export type RemoteConversationScope =
	/** Host-level RPC: not tied to a conversation's contents or control. */
	| { kind: "host" }
	/** Acts on the focused conversation (the task view's current tab). */
	| { kind: "focused" }
	/** Acts on the conversation named by the request. */
	| { kind: "task"; taskId: string }
	/** Starts a new conversation, which is shared with remote devices from the start. */
	| { kind: "create" }

function requestField(message: unknown, key: string): string | undefined {
	if (!message || typeof message !== "object") {
		return undefined
	}
	const value = (message as Record<string, unknown>)[key]
	return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/**
 * Classifies `service.method` by the conversation it touches. Unknown RPCs are
 * treated as host-level here because the allowlist (deny-by-default) already
 * rejects them before this runs.
 */
export function remoteConversationScope(service: string, method: string, message: unknown): RemoteConversationScope {
	switch (`${service}.${method}`) {
		case "cline.TaskService.newTask":
			return { kind: "create" }
		// Conversation-addressed RPCs carry the tab/task id in `value` (StringRequest).
		case "cline.TaskService.focusTask":
		case "cline.TaskService.closeTask":
		case "cline.TaskService.showTaskWithId": {
			const taskId = requestField(message, "value")
			return taskId ? { kind: "task", taskId } : { kind: "focused" }
		}
		// Conversation-acting RPCs: they drive whichever conversation is focused.
		case "cline.TaskService.askResponse":
		case "cline.TaskService.cancelTask":
		case "cline.TaskService.cancelQueuedPrompt":
		case "cline.TaskService.cancelBackgroundCommand":
		case "cline.TaskService.proceedWhileRunningCommand":
		case "cline.TaskService.clearTask":
		case "cline.TaskService.editMessageAndRegenerate":
		case "cline.TaskService.taskFeedback":
		case "cline.StateService.togglePlanActModeProto":
		case "cline.StateService.getSubagentRun":
			return { kind: "focused" }
		// Host-wide broadcast of every session's in-flight messages. The bridge
		// serves this one itself and forwards only the conversations that are
		// shared (see RemoteBridge.subscribeSharedPartials), so it is not tied to
		// one conversation here.
		case "cline.UiService.subscribeToPartialMessage":
			return { kind: "host" }
		// Transcript of a named task, or of the focused one when no id is given.
		case "cline.StateService.getTaskMessages": {
			const taskId = requestField(message, "taskId")
			return taskId ? { kind: "task", taskId } : { kind: "focused" }
		}
		default:
			return { kind: "host" }
	}
}
