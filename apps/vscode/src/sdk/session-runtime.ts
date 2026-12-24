import type { CoreSessionEvent } from "@cline/core"
import type { ConsecutiveMistakeLimitContext, ConsecutiveMistakeLimitDecision } from "@cline/shared"
import type { ClineMessage } from "@shared/ExtensionMessage"
import type { ClineAskResponse } from "@shared/WebviewMessage"
import type { MessageTranslatorState } from "./message-translator"
import type {
	AskQuestionAnswer,
	SdkInteractionCoordinator,
	SdkInteractionSink,
	ToolApprovalRequest,
} from "./sdk-interaction-coordinator"
import {
	nextFallbackTs,
	type SdkMessageCoordinator,
	type SdkMessageSink,
	type SessionEventListener,
} from "./sdk-message-coordinator"
import type { TaskProxy } from "./task-proxy"
import type { TurnStateTracker } from "./turn-state-tracker"

/**
 * The per-session conversation state one tab owns.
 *
 * Every session — the focused one and each background tab — gets its own
 * transcript (through its TaskProxy), translator, turn-state tracker, message
 * coordinator and interaction coordinator (pending tool approvals and
 * ask_question resolvers). Nothing is shared between sessions except the
 * process-wide MessageIdMinter, so message ids never collide across tabs and
 * one tab's stream can never land in another tab's transcript.
 */
export interface SessionRuntime {
	/** The task/session id this runtime belongs to. */
	sessionId: string
	/** The task shim whose MessageStateHandler holds this session's transcript. */
	task: TaskProxy
	translator: MessageTranslatorState
	turnState: TurnStateTracker
	messages: SdkMessageCoordinator
	interactions: SdkInteractionCoordinator
	/**
	 * This conversation's own remote-control switch: whether paired remote
	 * devices may see and control it. Off by default and never shared between
	 * tabs — sharing one conversation never exposes another. A switch that was
	 * on is remembered across window reloads (see SdkController).
	 */
	remoteControlEnabled: boolean
}

/**
 * A SdkMessageSink that resolves the focused session's coordinator on every
 * call. The Controller's coordinators are built once and hold their `messages`
 * option by value, so they receive this facade instead of one session's
 * coordinator: whichever tab the task view shows is the one they write to.
 */
export class FocusedMessageSink implements SdkMessageSink {
	constructor(private readonly getRuntime: () => SessionRuntime | undefined) {}

	private current(): SessionRuntime | undefined {
		return this.getRuntime()
	}

	nextTs(): number {
		return this.current()?.messages.nextTs() ?? nextFallbackTs()
	}

	onSessionEvent(listener: SessionEventListener): () => void {
		const runtime = this.current()
		return runtime ? runtime.messages.onSessionEvent(listener) : () => {}
	}

	emitSessionEvents(messages: ClineMessage[], event: CoreSessionEvent): void {
		this.current()?.messages.emitSessionEvents(messages, event)
	}

	appendMessages(messages: ClineMessage[]): void {
		this.current()?.messages.appendMessages(messages)
	}

	replaceMessages(messages: ClineMessage[]): void {
		this.current()?.messages.replaceMessages(messages)
	}

	appendAndEmit(messages: ClineMessage[], event: CoreSessionEvent): void {
		this.current()?.messages.appendAndEmit(messages, event)
	}

	emitHookMessage(message: ClineMessage): void {
		this.current()?.messages.emitHookMessage(message)
	}

	finalizeMessagesForSave(messages: ClineMessage[]): ClineMessage[] {
		return this.current()?.messages.finalizeMessagesForSave(messages) ?? messages
	}

	cancelPendingSave(): void {
		this.current()?.messages.cancelPendingSave()
	}
}

/**
 * The interaction-coordinator counterpart of FocusedMessageSink: pending
 * approvals and ask_question resolvers belong to the session that asked, and
 * the task view can only answer the one it shows.
 */
export class FocusedInteractionSink implements SdkInteractionSink {
	constructor(private readonly getRuntime: () => SessionRuntime | undefined) {}

	private current(): SessionRuntime | undefined {
		return this.getRuntime()
	}

	async handleConsecutiveMistakeLimitReached(
		context: ConsecutiveMistakeLimitContext,
	): Promise<ConsecutiveMistakeLimitDecision> {
		const runtime = this.current()
		if (!runtime) {
			return { action: "stop", reason: `mistake_limit_reached: ${context.reason}` }
		}
		return runtime.interactions.handleConsecutiveMistakeLimitReached(context)
	}

	async handleRequestToolApproval(request: ToolApprovalRequest): Promise<{ approved: boolean; reason?: string }> {
		const runtime = this.current()
		if (!runtime) {
			return { approved: false, reason: "No active session to approve the tool call." }
		}
		return runtime.interactions.handleRequestToolApproval(request)
	}

	async handleAskQuestion(question: string, options: string[], context: unknown): Promise<AskQuestionAnswer> {
		const runtime = this.current()
		if (!runtime) {
			return ""
		}
		return runtime.interactions.handleAskQuestion(question, options, context)
	}

	resolvePendingToolApproval(
		prompt: string | undefined,
		responseType: ClineAskResponse | undefined,
		images?: string[],
		files?: string[],
	): boolean {
		return this.current()?.interactions.resolvePendingToolApproval(prompt, responseType, images, files) ?? false
	}

	resolvePendingAskQuestion(prompt: string | undefined, images?: string[], files?: string[]): boolean {
		return this.current()?.interactions.resolvePendingAskQuestion(prompt, images, files) ?? false
	}

	clearPending(reason: string): void {
		this.current()?.interactions.clearPending(reason)
	}

	hasPendingInteraction(): boolean {
		return this.current()?.interactions.hasPendingInteraction() ?? false
	}
}
