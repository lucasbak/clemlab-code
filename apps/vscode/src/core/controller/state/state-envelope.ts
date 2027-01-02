// Builds the `State` envelope that is pushed to subscribers.
//
// Why this exists: the state snapshot used to inline the ENTIRE transcript
// (`clineMessages`) on every push. For a long session that is a multi-megabyte
// JSON blob stringified several times per second — the extension host retains
// each queued snapshot while the webview processes the previous one, which is
// how the heap reaches the V8 limit and the extension host dies with
// "JavaScript heap out of memory".
//
// The transcript is now only inlined when it is small. When it would exceed
// STATE_INLINE_LIMIT_BYTES the snapshot is sent with an empty `clineMessages`
// array plus the fields below, and clients fetch the transcript incrementally
// through StateService.getTaskMessages (keyed by epoch + message seq) while
// streaming updates keep arriving on UiService.subscribeToPartialMessage.
//
// Backwards compatibility: the new `State` fields default to 0/false, so an
// older webview (which ignores them and only reads `state_json`) keeps working
// as long as the transcript is small enough to inline; and a new webview
// treats a snapshot without `messages_omitted` exactly as before.
import type { ExtensionState } from "@/shared/ExtensionMessage"

/** Snapshots larger than this are sent without the inline transcript. */
export const STATE_INLINE_LIMIT_BYTES = 1_000_000

/** Rough per-message JSON overhead (keys, punctuation, small fields). */
const PER_MESSAGE_OVERHEAD_BYTES = 200

/** The `State` protobuf message, as produced by buildStateEnvelope(). */
export type StateSnapshot = {
	stateJson: string
	messagesEpoch: number
	messageCount: number
	messagesOmitted: boolean
}

/**
 * Cheap estimate of the serialized size of a transcript WITHOUT serializing
 * it. `text` and `reasoning` dominate a ClineMessage's JSON, so summing their
 * lengths plus a per-message overhead is close enough to decide whether the
 * transcript should be inlined — and it avoids allocating a multi-megabyte
 * string just to measure it.
 */
export function estimateTranscriptBytes(messages: ReadonlyArray<{ text?: string; reasoning?: string }>): number {
	let bytes = 0
	for (const message of messages) {
		bytes += PER_MESSAGE_OVERHEAD_BYTES
		if (message.text) {
			bytes += message.text.length
		}
		if (message.reasoning) {
			bytes += message.reasoning.length
		}
	}
	return bytes
}

/**
 * Serialize `state` into the wire envelope.
 *
 * - If the producer already omitted the transcript (`messagesOmitted`), the
 *   state is sent as-is with the envelope flags set.
 * - If the serialized state fits under STATE_INLINE_LIMIT_BYTES, it is sent
 *   inline (exactly the pre-existing behaviour).
 * - Otherwise the transcript is stripped and the envelope carries
 *   `messagesOmitted` + `messagesEpoch` + `messageCount` so the client can
 *   fetch it with getTaskMessages.
 */
export function buildStateEnvelope(state: ExtensionState): StateSnapshot {
	const messages = state.clineMessages ?? []
	const messagesEpoch = state.epoch ?? 0

	if (state.messagesOmitted === true) {
		return {
			stateJson: JSON.stringify(state),
			messagesEpoch,
			messageCount: state.messageCount ?? messages.length,
			messagesOmitted: true,
		}
	}

	// Decide from the estimate before serializing: a transcript over the limit
	// would otherwise be stringified in full (allocating the multi-megabyte string
	// this envelope exists to avoid) only to be measured and stripped. The
	// producer uses the same estimator for the same threshold, so this strips
	// exactly the transcripts it would have stripped.
	if (estimateTranscriptBytes(messages) > STATE_INLINE_LIMIT_BYTES) {
		return buildOmittedEnvelope(state, messages.length, messagesEpoch)
	}

	const stateJson = JSON.stringify(state)
	const sizeBytes = Buffer.byteLength(stateJson, "utf8")
	if (sizeBytes <= STATE_INLINE_LIMIT_BYTES) {
		return {
			stateJson,
			messagesEpoch,
			messageCount: messages.length,
			messagesOmitted: false,
		}
	}

	return buildOmittedEnvelope(state, messages.length, messagesEpoch)
}

/** The envelope for a state whose transcript is too large to inline. */
function buildOmittedEnvelope(state: ExtensionState, messageCount: number, messagesEpoch: number): StateSnapshot {
	const stripped: ExtensionState = {
		...state,
		clineMessages: [],
		messagesOmitted: true,
		messageCount,
	}
	return {
		stateJson: JSON.stringify(stripped),
		messagesEpoch,
		messageCount,
		messagesOmitted: true,
	}
}
