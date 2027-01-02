// Coalesces the streaming partial-message fan-out for one subscriber.
//
// Why this exists: the SDK emits one event per model delta, and each delta
// becomes a `partial: true` ClineMessage that carries the row's FULL state so
// far — the text accumulated, the whole command output, the complete tool JSON.
// Both UIs merge a row by `ts`, keeping the higher `seq` (the convergent-replica
// reducers in webview-ui/src/context/ExtensionStateContext.tsx and
// remote-ui/src/lib/conversation.ts), so an intermediate snapshot carries
// nothing the next one does not.
//
// Forwarding every delta costs one JSON frame per delta per subscriber: the host
// serializes the growing row for the sidebar, for each editor tab and for every
// paired or relayed device, and each UI parses that frame and re-renders the
// row. This class keeps at most one pending snapshot per row and delivers it on
// a short trailing window that starts at the first delta (a throttle, not a
// debounce: a stream that never pauses must still reach the view), so a burst
// costs one frame per window while the row keeps streaming smoothly.
//
// A finalized row (`partial` not true) is never delayed: the pending snapshot of
// that row is dropped (the final supersedes it), the snapshots of the other rows
// are delivered first so the order of rows on the wire is unchanged, and the
// final itself goes out immediately.

/** Trailing window that collapses a burst of deltas into one frame. */
export const PARTIAL_MESSAGE_COALESCE_MS = 50

export interface PartialMessageCoalescerOptions<TPayload> {
	/** Delivers one message now. Errors are the caller's business. */
	send: (message: TPayload, sessionId: string | undefined) => void
	/**
	 * Whether the subscriber still wants this message. Re-checked at delivery
	 * time, so a view that switched conversation inside the window does not get
	 * the row of the conversation it left.
	 */
	accept?: (message: TPayload, sessionId: string | undefined) => boolean
	/** Trailing window (ms) that collapses a burst of deltas into one frame. */
	coalesceMs?: number
}

export class PartialMessageCoalescer<TPayload extends { ts: number; partial?: boolean }> {
	private pending = new Map<number, { message: TPayload; sessionId: string | undefined }>()
	private timer?: NodeJS.Timeout
	private closed = false
	private coalescedCount = 0

	constructor(private readonly options: PartialMessageCoalescerOptions<TPayload>) {}

	/** Deltas dropped because a newer snapshot of the same row arrived first. */
	get coalesced(): number {
		return this.coalescedCount
	}

	/** Messages waiting for the window to close (test helper). */
	get pendingCount(): number {
		return this.pending.size
	}

	/**
	 * Offer one message. A partial snapshot replaces any pending snapshot of the
	 * same row; a finalized row is delivered immediately (and supersedes its own
	 * pending snapshot).
	 */
	push(message: TPayload, sessionId?: string): void {
		if (this.closed) {
			return
		}
		if (message.partial !== true) {
			this.pending.delete(message.ts)
			this.flush()
			this.deliver(message, sessionId)
			return
		}
		if (this.pending.has(message.ts)) {
			this.coalescedCount++
		}
		this.pending.set(message.ts, { message, sessionId })
		if (this.timer) {
			return
		}
		this.timer = setTimeout(() => {
			this.timer = undefined
			this.flush()
		}, this.options.coalesceMs ?? PARTIAL_MESSAGE_COALESCE_MS)
		this.timer.unref?.()
	}

	/** Deliver every pending snapshot now. */
	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
		if (this.pending.size === 0) {
			return
		}
		const pending = [...this.pending.values()]
		this.pending.clear()
		for (const entry of pending) {
			this.deliver(entry.message, entry.sessionId)
		}
	}

	/** Stop the window and drop what is pending (the subscriber is gone). */
	close(): void {
		this.closed = true
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
		this.pending.clear()
	}

	private deliver(message: TPayload, sessionId: string | undefined): void {
		if (this.closed) {
			return
		}
		if (this.options.accept && !this.options.accept(message, sessionId)) {
			return
		}
		this.options.send(message, sessionId)
	}
}
