/**
 * The transcript mirror (P1b): the extension mirrors the transcript of the
 * conversations it hosts on the platform's tunnel.
 *
 * The platform stores the messages append-only, keyed by conversation and a
 * sequence number this module assigns (1, 2, 3, … in transcript order). Each
 * `mirror` frame carries a batch and is answered by `mirrored` with `up_to_seq`:
 * that number is what the module resumes from, so a lost connection re-sends
 * only what the platform may not have stored — and the platform stores a
 * re-sent message nothing the second time.
 *
 * What is mirrored: the messages the human saw — their own prompts, the
 * assistant's answers, and tool output — cut at 64 KiB each. Internal rows
 * (API requests, reasoning, warnings) are not. A message is mirrored once it is
 * no longer streaming (`partial`).
 */

import type { ClineMessage } from "@/shared/ExtensionMessage"
import { MIRROR_BATCH, MIRROR_MAX_CHARS, type MirrorRole } from "./protocol"

/** How long a batch may wait for the platform's answer before it is sent again. */
const ACK_TIMEOUT_MS = 20_000

/** What the platform's answers come back on (the tunnel). */
export interface MirrorTransport {
	/** Sends a frame; false when the tunnel is not online, so the batch is retried when it is. */
	send(frame: object): boolean
}

/** A message assigned a sequence number and not yet acknowledged by the platform. */
interface PendingMessage {
	ts: number
	seq: number
	role: MirrorRole
	content: string
	truncated?: boolean
}

interface ConversationMirror {
	/** The transcript row `ts` -> the sequence number it was mirrored under. */
	seqByTs: Map<number, number>
	/** The highest sequence number the platform acknowledged. */
	ackedSeq: number
	/** The next sequence number to hand out: one past the highest ever assigned. */
	nextSeq: number
	/** Assigned and not yet acknowledged, in sequence order. */
	pending: PendingMessage[]
	/** True while a batch waits for its answer. */
	inFlight: boolean
	ackTimer?: ReturnType<typeof setTimeout>
}

/** The role a transcript row is mirrored as; undefined when the row is not part of the mirror. */
export function mirrorRole(message: ClineMessage): MirrorRole | undefined {
	if (message.type === "say") {
		switch (message.say) {
			case "task":
			case "user_feedback":
				return "user"
			case "text":
			case "completion_result":
			case "plan_completion_result":
				return "assistant"
			case "tool":
			case "command":
			case "command_output":
			case "mcp_server_response":
			case "mcp_notification":
			case "browser_action_result":
				return "tool"
			default:
				return undefined
		}
	}
	if (message.type === "ask") {
		switch (message.ask) {
			case "followup":
			case "plan_mode_respond":
			case "act_mode_respond":
			case "completion_result":
				return "assistant"
			case "tool":
			case "command":
			case "command_output":
			case "use_mcp_server":
			case "browser_action_launch":
				return "tool"
			default:
				return undefined
		}
	}
	return undefined
}

/** The text as it is mirrored: cut at the cap, with whether it was cut. */
export function mirrorText(text: string): { content: string; truncated: boolean } {
	if (text.length > MIRROR_MAX_CHARS) {
		return { content: text.slice(0, MIRROR_MAX_CHARS), truncated: true }
	}
	return { content: text, truncated: false }
}

/** One open conversation's mirror state. */
export class TranscriptMirror {
	private readonly conversations = new Map<string, ConversationMirror>()

	/** Fired when the platform refuses a batch: `reason` is its error code. */
	onRefused?: (chatRef: string, reason: string) => void

	constructor(private readonly transport: MirrorTransport) {}

	/** Mirrors what is new in a conversation's transcript. */
	observe(chatRef: string, messages: ClineMessage[]): void {
		const state = this.state(chatRef)
		for (const message of messages) {
			if (message.partial || state.seqByTs.has(message.ts)) {
				continue
			}
			const role = mirrorRole(message)
			const text = message.text?.trim()
			if (!role || !text) {
				continue
			}
			const seq = state.nextSeq
			state.nextSeq = seq + 1
			state.seqByTs.set(message.ts, seq)
			const { content, truncated } = mirrorText(text)
			state.pending.push({ ts: message.ts, seq, role, content, ...(truncated ? { truncated: true } : {}) })
		}
		this.flush(chatRef)
	}

	/**
	 * Marks the first `upToSeq` mirrorable messages of a transcript as already
	 * stored. The session registration carries the conversation's `mirror_seq`,
	 * so a restarted editor continues the numbering instead of starting over.
	 */
	seed(chatRef: string, upToSeq: number, messages: ClineMessage[]): void {
		const state = this.state(chatRef)
		if (upToSeq <= state.ackedSeq) {
			return
		}
		state.ackedSeq = upToSeq
		state.nextSeq = Math.max(state.nextSeq, upToSeq + 1)
		let seq = 0
		for (const message of messages) {
			if (seq >= upToSeq) {
				break
			}
			if (message.partial || !mirrorRole(message) || !message.text?.trim()) {
				continue
			}
			seq += 1
			state.seqByTs.set(message.ts, seq)
		}
	}

	/** The platform's answer to a `mirror` frame (`mirrored` or `error`). */
	handleAnswer(answer: Record<string, unknown>): void {
		const chatRef = typeof answer.chat_ref === "string" ? answer.chat_ref : undefined
		const state = chatRef ? this.conversations.get(chatRef) : undefined
		if (!chatRef || !state || !state.inFlight) {
			return
		}
		if (answer.type === "mirrored") {
			const upTo = typeof answer.up_to_seq === "number" ? answer.up_to_seq : state.ackedSeq
			state.ackedSeq = Math.max(state.ackedSeq, upTo)
			state.pending = state.pending.filter((pending) => pending.seq > state.ackedSeq)
			this.settle(state)
			this.flush(chatRef)
			return
		}
		if (answer.type === "error") {
			// refused (the session is not registered yet, the frame was too large): the
			// batch stays pending and is sent again when the tunnel is next online
			this.settle(state)
			this.onRefused?.(chatRef, String(answer.error ?? "error"))
		}
	}

	/** The tunnel came online: re-sends what the platform has not acknowledged. */
	resume(): void {
		for (const chatRef of this.conversations.keys()) {
			this.flush(chatRef)
		}
	}

	/** Forgets a conversation that is no longer open (its position is seeded again from the session). */
	forget(chatRef: string): void {
		const state = this.conversations.get(chatRef)
		if (state?.ackTimer) {
			clearTimeout(state.ackTimer)
		}
		this.conversations.delete(chatRef)
	}

	/** Drops every conversation (the tunnel was stopped, the token removed). */
	reset(): void {
		for (const chatRef of [...this.conversations.keys()]) {
			this.forget(chatRef)
		}
	}

	private state(chatRef: string): ConversationMirror {
		let state = this.conversations.get(chatRef)
		if (!state) {
			state = { seqByTs: new Map(), ackedSeq: 0, nextSeq: 1, pending: [], inFlight: false }
			this.conversations.set(chatRef, state)
		}
		return state
	}

	private flush(chatRef: string): void {
		const state = this.conversations.get(chatRef)
		if (!state || state.inFlight || state.pending.length === 0) {
			return
		}
		const messages = state.pending.slice(0, MIRROR_BATCH).map((pending) => ({
			seq: pending.seq,
			role: pending.role,
			content: pending.content,
			...(pending.truncated ? { truncated: true } : {}),
		}))
		if (!this.transport.send({ type: "mirror", chat_ref: chatRef, messages })) {
			return // not online: `resume()` sends it when the tunnel is back
		}
		state.inFlight = true
		state.ackTimer = setTimeout(() => this.settle(state), ACK_TIMEOUT_MS)
	}

	private settle(state: ConversationMirror): void {
		if (state.ackTimer) {
			clearTimeout(state.ackTimer)
			state.ackTimer = undefined
		}
		state.inFlight = false
	}
}
