import type { ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { Logger } from "@/shared/services/Logger"
import type { SdkInteractionSink } from "./sdk-interaction-coordinator"
import { nextTranscriptTs, type SdkMessageSink } from "./sdk-message-coordinator"
import { isAbortError, type SdkSessionLifecycle } from "./sdk-session-lifecycle"
import type { SdkSessionRebuildScheduler } from "./sdk-session-rebuild-scheduler"
import type { SdkTaskHistory } from "./sdk-task-history"
import { createTaskProxy, type TaskProxy } from "./task-proxy"

export interface SdkTaskControlCoordinatorOptions {
	sessions: SdkSessionLifecycle
	interactions: SdkInteractionSink
	messages: SdkMessageSink
	taskHistory: SdkTaskHistory
	getTask: () => TaskProxy | undefined
	setTask: (task: TaskProxy | undefined) => void
	onAskResponse: (text?: string, images?: string[], files?: string[]) => Promise<void>
	resetMessageTranslator: () => void
	postStateToWebview: () => Promise<void>
	rebuilds: Pick<SdkSessionRebuildScheduler, "runTaskTransition">
	/**
	 * Drops the StateManager's task-scoped settings overlay for a task (persisting
	 * pending writes first). Task settings — e.g. autoApprovalSettings written by
	 * toggling auto-approve while a task is open — shadow global settings in
	 * getGlobalSettingsKey(). If the overlay outlives the task view, later
	 * global updates are accepted but never surface in posted state (the stale
	 * overlay version wins), which froze the auto-approve checkboxes after
	 * "New Task" (#13260). Must run whenever the task view is cleared or
	 * switched to another task. Passing the outgoing task id drops only that
	 * conversation's overlay, leaving background tabs' own settings intact.
	 */
	clearTaskSettings: (taskId?: string) => Promise<void>
	/**
	 * Sets the authoritative turn phase. showTaskWithId must derive the phase
	 * from the reopened conversation (resumable/completed) — leaving the
	 * previous task's phase in place hides the Resume button for interrupted
	 * sessions opened from History (and can leak stale buttons in general).
	 */
	setTurnPhase: (phase: TurnPhase, anchorTs?: number) => void
	/**
	 * Raise the cancel fence SYNCHRONOUSLY before aborting the SDK session: bump the epoch so any
	 * straggler events the SDK emits after the abort request carry the old epoch (and are dropped
	 * by the webview), and mark the active turn cancelled so the session-event coordinator
	 * suppresses its remaining DISPLAY output (usage is still accounted).
	 */
	raiseCancelFence?: () => void
}

export class SdkTaskControlCoordinator {
	/**
	 * Generation counter for task-view mutations (showTaskWithId / clearTask).
	 * showTaskWithId awaits several reads before installing the task proxy; a
	 * request that loses the race to a newer mutation abandons installation at
	 * the next fence check so the user's latest selection always wins.
	 */
	private taskViewGeneration = 0

	constructor(private readonly options: SdkTaskControlCoordinatorOptions) {}

	async cancelClineTaskOnSignOut(isClineManagedProvider: boolean): Promise<void> {
		const activeSession = this.options.sessions.getActiveSession()
		if (!isClineManagedProvider || !activeSession?.isRunning) {
			return
		}

		await this.cancelTask()
	}

	async cancelTask(): Promise<void> {
		this.options.interactions.clearPending("Task cancelled")

		const activeSession = this.options.sessions.getActiveSession()
		if (!activeSession) {
			Logger.warn("[SdkController] cancelTask: No active session")
			return
		}

		const { sdkHost, sessionId } = activeSession

		// FENCE FIRST: raise the cancel fence synchronously BEFORE awaiting the abort. Any event
		// the SDK emits after this point carries the old epoch (dropped by the webview) and is
		// marked cancelled (display suppressed by the session-event coordinator; usage still
		// accounted). Order matters — aborting first would leave a window where a straggler gets
		// the new epoch.
		this.options.raiseCancelFence?.()

		try {
			await sdkHost.abort(sessionId)
		} catch (error) {
			if (!isAbortError(error)) {
				Logger.error("[SdkController] Failed to abort session:", error)
			} else {
				Logger.debug(`[SdkController] AbortError during cancelTask (expected): ${sessionId}`)
			}
		}

		this.options.sessions.setRunning(false)

		const resumeMessage: ClineMessage = {
			ts: nextTranscriptTs(this.options.messages),
			type: "ask",
			ask: "resume_task",
			text: "",
			partial: false,
		}
		this.options.messages.appendAndEmit([resumeMessage], { type: "status", payload: { sessionId, status: "cancelled" } })

		await this.options.postStateToWebview()
		Logger.log(`[SdkController] Task cancelled: ${sessionId}`)
	}

	/**
	 * Whether the task in view has a session that is still running behind it. A
	 * conversation like that stays open as a background tab when the view moves
	 * away, so its pending approval, transcript, settings overlay and streaming
	 * state must all survive the move — none of them may be cleared here.
	 */
	private isLive(taskId: string | undefined): boolean {
		return Boolean(taskId && this.options.sessions.getSession?.(taskId))
	}

	/**
	 * Clears the task view under a new task-view generation and returns that
	 * generation's fence. A caller installing a task next (a task start) keeps
	 * this fence rather than claiming again after the await: a selection made
	 * while the view was clearing must win over it.
	 *
	 * Clearing the view never ends a session: a conversation whose session is
	 * still live becomes a background tab and keeps running (the tab bar lists
	 * it). Ending a conversation is explicit — cancelTask, or closing its tab.
	 */
	async clearTask(): Promise<() => boolean> {
		// Supersede any in-flight showTaskWithId so it cannot re-install a task
		// after the user cleared the view (e.g. clicked New Task).
		const generation = ++this.taskViewGeneration
		const isSuperseded = () => generation !== this.taskViewGeneration
		// Reject a pending approval before the view clears — unless the conversation
		// keeps running as a background tab, where that approval is still answerable.
		if (!this.isLive(this.options.getTask()?.taskId)) {
			this.options.interactions.clearPending("Task cleared")
		}
		await this.options.rebuilds.runTaskTransition(async () => {
			if (generation !== this.taskViewGeneration) {
				return
			}

			const task = this.options.getTask()
			const staysLive = this.isLive(task?.taskId)
			if (task && !staysLive) {
				// SDK session persistence owns conversation history. Do not write classic
				// ui_messages.json here; history viewing reloads from SDK readMessages().
				this.options.messages.cancelPendingSave()
				task.messageStateHandler.clear()
			}

			this.options.setTask(undefined)

			if (!staysLive) {
				await this.options.clearTaskSettings(task?.taskId)
				this.options.resetMessageTranslator()
			}
		})
		return isSuperseded
	}

	/**
	 * Opens a task from History. The view generation is allocated synchronously
	 * on entry — BEFORE any asynchronous work, including the history lookup —
	 * so the newest user selection always holds the newest generation and every
	 * older in-flight request self-abandons at its next fence check. (The
	 * lookup used to live in SdkController before the generation was taken; a
	 * stalled preflight could then re-enter with a NEWER generation than a
	 * later selection and replace it.)
	 *
	 * The task shown before keeps running: a conversation whose session is live
	 * becomes a background tab (the tab bar lists it) instead of being ended
	 * here. A conversation that is itself already live never reaches this
	 * method — SdkController shows it by focus.
	 *
	 * Returns the task's HistoryItem, or undefined when the task is unknown.
	 * A superseded call still returns the item (the lookup succeeded); it just
	 * skips mutating the task view.
	 */
	async showTaskWithId(taskId: string): Promise<HistoryItem | undefined> {
		const generation = ++this.taskViewGeneration
		const isSuperseded = (): boolean => {
			if (generation === this.taskViewGeneration) {
				return false
			}
			Logger.debug(`[SdkController] showTaskWithId superseded by a newer selection; skipping: ${taskId}`)
			return true
		}

		let historyItem: HistoryItem | undefined
		try {
			historyItem = await this.options.taskHistory.findHistoryItem(taskId)
		} catch (error) {
			Logger.error(`[SdkController] Failed to look up task in history: ${taskId}`, error)
			return undefined
		}
		if (!historyItem) {
			Logger.error(`[SdkController] Task not found in history: ${taskId}`)
			return undefined
		}

		// FENCE: a superseded request must not touch the task view a newer
		// selection just installed.
		if (isSuperseded()) {
			return historyItem
		}

		await this.options.rebuilds.runTaskTransition(async () => {
			try {
				// The outgoing conversation keeps running when its session is live: it
				// becomes a background tab, so its pending approval, transcript and
				// streaming state must survive the view move. Only a task with nothing
				// running behind it is torn down here.
				const outgoing = this.options.getTask()
				const outgoingStaysLive = this.isLive(outgoing?.taskId)
				if (!outgoingStaysLive) {
					// Reject any outstanding approval before tearing down the old session.
					// Approval resolvers live on the shared interaction coordinator, so
					// ending the session alone does not discard them; if one leaks across
					// this task switch, the first message sent in the newly selected task
					// is consumed as the old task's response.
					this.options.interactions.clearPending("Task switched")
				}
				if (isSuperseded()) {
					return
				}

				// FENCE: everything below mutates the shared task view (clearing the
				// current task, installing the new proxy, setting the turn phase). If a
				// newer showTaskWithId/clearTask started while this call awaited I/O,
				// bail out so the stale request cannot clobber the newer selection.
				if (isSuperseded()) {
					return historyItem
				}

				const currentTask = this.options.getTask()
				if (currentTask && !outgoingStaysLive) {
					currentTask.messageStateHandler.clear()
				}

				if (!outgoingStaysLive) {
					// The outgoing task's settings overlay must not apply to the newly
					// opened task (see clearTaskSettings option doc). A background tab
					// keeps its own overlay: it is still that conversation's settings.
					await this.options.clearTaskSettings(currentTask?.taskId)
					this.options.resetMessageTranslator()
				}

				// Load messages before installing the new task proxy so any concurrent
				// postStateToWebview() caller never sees the new id with empty messages.
				const isLegacyTask = await this.options.taskHistory.isLegacyTask(taskId)
				const sessionStatus = isLegacyTask ? undefined : await this.options.taskHistory.getSessionStatus(taskId)
				const rawMessages = await this.options.taskHistory.getClineMessages(taskId)
				if (isSuperseded()) {
					return historyItem
				}
				const messages = this.options.messages.finalizeMessagesForSave(rawMessages)
				const cleanedMessages = isLegacyTask
					? this.appendLegacyTaskWarning(messages)
					: messages.length > 0
						? stripResumeAsks(messages)
						: []

				const task = createTaskProxy(
					taskId,
					(text?: string, images?: string[], files?: string[]) => this.options.onAskResponse(text, images, files),
					() => this.cancelTask(),
				)
				if (cleanedMessages.length > 0) {
					task.messageStateHandler.addMessages(cleanedMessages)
				}
				this.options.setTask(task)

				// A reopened conversation is never blocked on an approval: no synthetic
				// resume ask is appended (see stripResumeAsks), the composer is live, and
				// the next prompt continues the conversation — askResponse rebuilds the
				// session from history when there is no live one. The phase only decides
				// the footer: a session whose last turn ended cleanly keeps the normal
				// completed footer, everything else reopens as an idle chat.
				const lastMessage = cleanedMessages.at(-1)
				if (sessionStatus === "completed" && lastMessage) {
					this.options.setTurnPhase("completed", lastMessage.ts)
				} else {
					this.options.setTurnPhase("idle")
				}

				if (cleanedMessages.length > 0) {
					Logger.log(`[SdkController] Loaded ${cleanedMessages.length} messages for task: ${taskId}`)
				} else {
					Logger.log(`[SdkController] No messages found for task: ${taskId}`)
				}

				// The final state update below includes the loaded clineMessages. Avoid pushing
				// each historical message through the partial-message stream one-by-one; for
				// long tasks that serial loop can dominate history-open latency.
				await this.options.postStateToWebview()
				Logger.log(`[SdkController] Showing task: ${taskId}`)
			} catch (error) {
				Logger.error("[SdkController] Failed to show task:", error)
			}
			return undefined
		})
		return historyItem
	}

	private appendLegacyTaskWarning(messages: ClineMessage[]): ClineMessage[] {
		const cleanedMessages = stripResumeAsks(messages)
		cleanedMessages.push({
			ts: Date.now(),
			type: "say",
			say: "text",
			text: "⚠️ This is a legacy task. It may not work as well because tool names may have changed.",
		})
		return cleanedMessages
	}
}

/**
 * Drops the synthetic resume asks older builds appended when a task was
 * reopened. They are not part of the conversation, and their presence made the
 * footer offer Resume Task on every reopened chat — sending a prompt is enough
 * to continue it (askResponse rebuilds the session from history).
 */
function stripResumeAsks(messages: ClineMessage[]): ClineMessage[] {
	return messages.filter((m) => m.ask !== "resume_task" && m.ask !== "resume_completed_task")
}
