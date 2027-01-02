import type { CoreSessionEvent } from "@cline/core"
import type { ClineApiReqInfo, ClineMessage } from "@shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import type { MessageIdMinter } from "./message-id-minter"
import type { TaskProxy } from "./task-proxy"
import { pushMessageToWebview } from "./webview-grpc-bridge"

export type SessionEventListener = (messages: ClineMessage[], event: CoreSessionEvent) => void

/** How many row identities keep their first-seen wall clock in memory. */
const MAX_CREATED_AT_ENTRIES = 5_000

let fallbackClockTs = 0

/**
 * Clock fallback for transcript ids when no minter is wired (partial test
 * doubles, non-SDK hosts). Strictly increasing: two rows minted in the same
 * millisecond must never share a ts, because ts is the message identity — a
 * collision makes one row silently replace the other.
 */
export function nextFallbackTs(): number {
	const now = Date.now()
	fallbackClockTs = now > fallbackClockTs ? now : fallbackClockTs + 1
	return fallbackClockTs
}

/**
 * Mint the next transcript message ts: the shared minter when one is wired,
 * otherwise the monotonic clock fallback.
 */
export function nextTranscriptTs(messages?: { nextTs?: () => number }): number {
	const minted = messages?.nextTs?.()
	return minted !== undefined ? minted : nextFallbackTs()
}

export interface SdkMessageCoordinatorOptions {
	getTask: () => TaskProxy | undefined
	/**
	 * The process-wide id/seq/epoch authority. When provided, every message flowing to the
	 * webview is stamped with a fresh `seq` and the current `epoch` so the webview can merge
	 * convergently and fence stale traffic. Optional for tests.
	 */
	getMinter?: () => MessageIdMinter
}

/**
 * The message-channel surface every coordinator depends on. SdkMessageCoordinator
 * implements it for one session; SdkController passes a facade that resolves the
 * focused session's coordinator, so the coordinators (built once per Controller)
 * always address whichever session the task view is showing.
 */
export interface SdkMessageSink {
	nextTs(): number
	onSessionEvent(listener: SessionEventListener): () => void
	emitSessionEvents(messages: ClineMessage[], event: CoreSessionEvent): void
	appendMessages(messages: ClineMessage[]): void
	replaceMessages(messages: ClineMessage[]): void
	appendAndEmit(messages: ClineMessage[], event: CoreSessionEvent): void
	emitHookMessage(message: ClineMessage): void
	finalizeMessagesForSave(messages: ClineMessage[]): ClineMessage[]
	cancelPendingSave(): void
}

export class SdkMessageCoordinator implements SdkMessageSink {
	private readonly sessionEventListeners = new Set<SessionEventListener>()
	private readonly createdAtByTs = new Map<number, number>()
	private saveClineMessagesTimer: ReturnType<typeof setTimeout> | undefined

	constructor(private readonly options: SdkMessageCoordinatorOptions) {}

	/**
	 * Mint the next transcript message `ts` from the process-wide minter.
	 *
	 * Every ClineMessage in a transcript must come from ONE monotonic sequence:
	 * the translator mints ids from the boot-seeded `MessageIdMinter`, so a row
	 * minted from the wall clock (`Date.now()`) instead sorts as if it were
	 * millions of messages in the future — a user prompt lands at the very end of
	 * the conversation and every reply minted after it sorts before it. Fall back
	 * to the clock only when no minter is wired (tests, non-SDK hosts).
	 */
	nextTs(): number {
		return this.options.getMinter?.()?.nextId() ?? nextFallbackTs()
	}

	/**
	 * Stamp `seq` (freshness) and `epoch` (fence) on each message IN PLACE, synchronously,
	 * before it is stored or emitted. The same object references are added to the message state
	 * handler AND emitted through the partial stream, so both channels carry identical stamps.
	 * A message that is updated (partial → final, same id) passes through again and gets a NEW,
	 * higher `seq`, so the webview always keeps the freshest copy regardless of arrival order.
	 *
	 * `createdAt` is the wall-clock time the row first appeared, which is what clients show
	 * ("5 minutes ago"). It is stamped once per identity and kept across that row's updates.
	 * `createdAt: false` is for a rehydrated history transcript: the row keeps the clock it
	 * already carries (sdkMessagesToClineMessages attributes each row to the `ts` the SDK
	 * persisted on the message that produced it), and a row that carries none stays untimed
	 * rather than claiming "just now".
	 */
	private stamp(messages: ClineMessage[], options: { createdAt?: boolean } = {}): void {
		const minter = this.options.getMinter?.()
		if (!minter) {
			return
		}
		const epoch = minter.epoch
		for (const message of messages) {
			message.seq = minter.nextSeq()
			message.epoch = epoch
			if (options.createdAt === false) {
				if (message.createdAt !== undefined) {
					this.rememberCreatedAt(message.ts, message.createdAt)
				}
				continue
			}
			const createdAt = message.createdAt ?? this.createdAtByTs.get(message.ts) ?? Date.now()
			message.createdAt = createdAt
			this.rememberCreatedAt(message.ts, createdAt)
		}
	}

	/** Remembers a row's first-seen time, bounded so a long-lived host cannot grow forever. */
	private rememberCreatedAt(ts: number, createdAt: number): void {
		this.createdAtByTs.set(ts, createdAt)
		if (this.createdAtByTs.size > MAX_CREATED_AT_ENTRIES) {
			// Map iterates in insertion order: drop the oldest identities first.
			const oldest = this.createdAtByTs.keys().next().value
			if (oldest !== undefined) {
				this.createdAtByTs.delete(oldest)
			}
		}
	}

	dispose(): void {
		this.cancelPendingSave()
		this.sessionEventListeners.clear()
	}

	cancelPendingSave(): void {
		if (this.saveClineMessagesTimer) {
			clearTimeout(this.saveClineMessagesTimer)
			this.saveClineMessagesTimer = undefined
		}
	}

	onSessionEvent(listener: SessionEventListener): () => void {
		this.sessionEventListeners.add(listener)
		return () => {
			this.sessionEventListeners.delete(listener)
		}
	}

	emitSessionEvents(messages: ClineMessage[], event: CoreSessionEvent): void {
		for (const listener of this.sessionEventListeners) {
			try {
				listener(messages, event)
			} catch (error) {
				Logger.error("[SdkController] Error in session event listener:", error)
			}
		}
	}

	appendMessages(messages: ClineMessage[]): void {
		// Stamp seq/epoch BEFORE storing/emitting so both the message-state handler and the
		// partial-message stream carry identical, freshness-ordered, epoch-fenced messages.
		this.stamp(messages)

		const task = this.options.getTask()
		if (!task?.messageStateHandler) {
			return
		}

		task.messageStateHandler.addMessages(messages)
	}

	replaceMessages(messages: ClineMessage[]): void {
		// A rehydrated history transcript: each row keeps the wall clock the SDK message it was
		// rendered from carried, and a row with none stays untimed (see stamp) rather than
		// claiming "just now" for an old conversation.
		this.stamp(messages, { createdAt: false })

		const task = this.options.getTask()
		if (!task?.messageStateHandler) {
			return
		}

		task.messageStateHandler.replaceMessages(messages)
	}

	appendAndEmit(messages: ClineMessage[], event: CoreSessionEvent): void {
		this.appendMessages(messages)
		this.emitSessionEvents(messages, event)
	}

	emitHookMessage(message: ClineMessage): void {
		this.appendMessages([message])
		pushMessageToWebview(message).catch(() => {})
	}

	/**
	 * Finalize messages for saving to disk when a task is being cleared.
	 * - Strips `partial` flags so the UI doesn't show a streaming/cancel state
	 * - Updates the last `api_req_started` with a cancel reason if it has no cost
	 */
	finalizeMessagesForSave(messages: ClineMessage[]): ClineMessage[] {
		// Which request row is the last one, found in a single backward pass: the
		// per-row scan this replaces made finalizing a long transcript quadratic.
		let lastApiReqIndex = -1
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]
			if (message.type === "say" && message.say === "api_req_started") {
				lastApiReqIndex = index
				break
			}
		}

		return messages.map((msg, index) => {
			const updated = { ...msg }

			if (updated.partial) {
				delete updated.partial
			}

			if (updated.type === "say" && updated.say === "api_req_started") {
				try {
					const info: ClineApiReqInfo = JSON.parse(updated.text || "{}")
					if (info.cost === undefined && info.cancelReason === undefined) {
						const isLast = index === lastApiReqIndex
						if (isLast) {
							info.cancelReason = "user_cancelled"
							updated.text = JSON.stringify(info)
						}
					}
				} catch {
					// Ignore parse errors from legacy or malformed messages.
				}
			}

			return updated
		})
	}
}
