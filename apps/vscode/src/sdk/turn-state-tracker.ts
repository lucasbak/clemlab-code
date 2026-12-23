import type { TurnPhase, TurnState } from "@shared/ExtensionMessage"
import type { MessageIdMinter } from "./message-id-minter"

// Authoritative UI-mode tracker for the current agent turn.
//
// The backend knows the true phase at every SDK lifecycle point (it drives the session and owns
// every interaction promise), so it sets the phase explicitly here rather than letting the
// webview infer it from the tail of the message array. The webview renders
// footer/buttons/thinking from this.
//
// Each transition stamps a fresh `seq` from the shared minter so the webview keeps only the
// newest TurnState and ignores stale/out-of-order ones (a late "streaming" can never overwrite
// a newer "completed").

export class TurnStateTracker {
	private phase: TurnPhase = "idle"
	private anchorTs: number | undefined
	private seq: number

	constructor(private readonly minter: MessageIdMinter) {
		this.seq = minter.nextSeq()
	}

	/** Set the phase (and optional anchor message ts), advancing seq. No-op metadata if unchanged. */
	set(phase: TurnPhase, anchorTs?: number): void {
		this.phase = phase
		this.anchorTs = anchorTs
		this.seq = this.minter.nextSeq()
	}

	/**
	 * Re-stamps the current phase with a fresh seq without changing it.
	 *
	 * The seq fence is process-wide, so a conversation the view returns to holds
	 * a seq older than the one it left. A client that keeps only the highest-seq
	 * TurnState (the webview replica) would then ignore the phase it is handed
	 * and keep the other conversation's — "thinking" with a Cancel button on an
	 * idle conversation. Touching when the view moves makes the phase we hand
	 * over the newest one.
	 */
	touch(): void {
		this.seq = this.minter.nextSeq()
	}

	/** Current immutable snapshot for inclusion in the state payload. */
	get(): TurnState {
		return { phase: this.phase, anchorTs: this.anchorTs, seq: this.seq }
	}

	get currentPhase(): TurnPhase {
		return this.phase
	}
}
