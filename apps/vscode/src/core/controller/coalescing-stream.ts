// Latest-wins coalescing + backpressure for a single outbound stream.
//
// Why this exists: state snapshots (and any other idempotent "send the whole
// current value" stream) are pushed fire-and-forget to consumers that may be
// slow, hidden, reloaded, or gone. `webview.postMessage()` returns a Thenable
// that only settles once the consumer has processed the frame, so without a
// gate every push in a burst queues up behind the previous one and the
// extension host retains one full snapshot per queued frame — for a large
// transcript that is tens of megabytes per second of heap growth.
//
// The contract implemented here:
//  - at most ONE send is in flight per stream;
//  - while a send is in flight, newer payloads replace older pending ones
//    (latest-wins — snapshots are idempotent, so dropping an intermediate one
//    is safe);
//  - when the in-flight send settles, the pending (newest) payload is flushed;
//  - a watchdog retries with the newest payload if a send does not settle
//    within `sendTimeoutMs` (a hung postMessage must not wedge the stream);
//  - a rejected send is reported through `onError` (callers evict the
//    subscriber).
//
// This must NOT be used for delta streams (e.g. partial message updates)
// where every frame carries unique information.
import { Logger } from "@/shared/services/Logger"

export interface CoalescingStreamOptions<TPayload> {
	/** Delivers one payload. Rejections are reported via `onError`. */
	send: (payload: TPayload) => Promise<unknown> | unknown
	/** Optional coalescing window (ms) before the first send of a burst. */
	minIntervalMs?: number
	/** Watchdog: a send that has not settled after this long is abandoned and retried. */
	sendTimeoutMs?: number
	/** Called when a send rejects (or throws synchronously). */
	onError?: (error: unknown) => void
	/** Label used in log lines. */
	name?: string
}

export interface CoalescingStreamStats {
	/** Payloads handed to `send`. */
	sent: number
	/** Payloads superseded by a newer one before they could be sent. */
	coalesced: number
	/** Sends abandoned by the watchdog. */
	timedOut: number
	/** Sends that rejected. */
	failed: number
}

export class CoalescingStream<TPayload> {
	private inFlight = false
	private pending: TPayload | undefined
	private hasPending = false
	private closed = false
	private generation = 0
	private watchdog?: NodeJS.Timeout
	private coalesceTimer?: NodeJS.Timeout
	private readonly stats: CoalescingStreamStats = { sent: 0, coalesced: 0, timedOut: 0, failed: 0 }

	constructor(private readonly options: CoalescingStreamOptions<TPayload>) {}

	get isClosed(): boolean {
		return this.closed
	}

	get isInFlight(): boolean {
		return this.inFlight
	}

	get hasQueued(): boolean {
		return this.hasPending
	}

	getStats(): Readonly<CoalescingStreamStats> {
		return { ...this.stats }
	}

	/**
	 * Offer a payload. Never throws. If a send is in flight (or a coalescing
	 * window is open) the payload replaces any earlier pending one.
	 */
	push(payload: TPayload): void {
		if (this.closed) {
			return
		}
		if (this.hasPending) {
			this.stats.coalesced++
		}
		this.pending = payload
		this.hasPending = true
		if (this.inFlight) {
			return
		}
		const minIntervalMs = this.options.minIntervalMs ?? 0
		if (minIntervalMs > 0) {
			if (this.coalesceTimer) {
				return
			}
			this.coalesceTimer = setTimeout(() => {
				this.coalesceTimer = undefined
				this.flushPending()
			}, minIntervalMs)
			this.coalesceTimer.unref?.()
			return
		}
		this.flushPending()
	}

	/**
	 * Send one payload immediately and await it, propagating failures to the
	 * caller. Used for the initial snapshot of a subscription. While it is in
	 * flight, `push()` payloads are held as pending and flushed afterwards.
	 */
	async sendInitial(payload: TPayload): Promise<void> {
		await this.runSend(payload, true)
	}

	/** Stop all activity: drop any pending payload and ignore future pushes. */
	close(): void {
		this.closed = true
		this.hasPending = false
		this.pending = undefined
		if (this.coalesceTimer) {
			clearTimeout(this.coalesceTimer)
			this.coalesceTimer = undefined
		}
		this.disarmWatchdog()
		this.generation++
		this.inFlight = false
	}

	private flushPending(): void {
		if (this.closed || this.inFlight || !this.hasPending) {
			return
		}
		const payload = this.pending as TPayload
		this.pending = undefined
		this.hasPending = false
		void this.runSend(payload, false)
	}

	private async runSend(payload: TPayload, rethrow: boolean): Promise<void> {
		if (this.closed) {
			return
		}
		this.inFlight = true
		const generation = ++this.generation
		this.stats.sent++
		this.armWatchdog(generation)
		try {
			await this.options.send(payload)
			if (this.generation !== generation) {
				return // abandoned by the watchdog; a newer send owns the stream
			}
			this.disarmWatchdog()
			this.inFlight = false
			this.flushPending()
		} catch (error) {
			if (this.generation !== generation) {
				return
			}
			this.disarmWatchdog()
			this.inFlight = false
			this.hasPending = false
			this.pending = undefined
			this.stats.failed++
			this.options.onError?.(error)
			if (rethrow) {
				throw error
			}
		}
	}

	private armWatchdog(generation: number): void {
		const timeoutMs = this.options.sendTimeoutMs ?? 0
		if (timeoutMs <= 0) {
			return
		}
		this.watchdog = setTimeout(() => {
			if (this.generation !== generation || !this.inFlight) {
				return
			}
			this.watchdog = undefined
			this.stats.timedOut++
			Logger.warn(
				`[CoalescingStream] ${this.options.name ?? "stream"} send did not settle in ${timeoutMs}ms; retrying with latest payload`,
			)
			// Abandon the hung send. Bump the generation so its eventual settle is ignored.
			this.generation++
			this.inFlight = false
			this.flushPending()
		}, timeoutMs)
		this.watchdog.unref?.()
	}

	private disarmWatchdog(): void {
		if (this.watchdog) {
			clearTimeout(this.watchdog)
			this.watchdog = undefined
		}
	}
}
