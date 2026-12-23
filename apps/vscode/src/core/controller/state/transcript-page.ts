import type { ClineMessage } from "@shared/ExtensionMessage"

// Shaping for transcript pages served by StateService.getTaskMessages.
//
// The persisted transcript is the full-fidelity record (session file on disk);
// what crosses the wire is a *display page*. Two rules keep a page light without
// changing what either UI shows for the rows it is actually reading:
//
//   1. The live tail (the last LIVE_TAIL_ROWS rows) is served verbatim — those
//      are the rows the user is watching stream.
//   2. Older rows are capped: tool/command output is head/tail elided with a
//      marker, reasoning is truncated, and base64 attachments are replaced by a
//      tiny placeholder so `images.length` (and therefore row visibility) is
//      unchanged while a 900 KB screenshot stops being part of every page that
//      contains its row.
//
// Both the VS Code webview and the paired remote UI read pages through the same
// handler, so applying the shaping here is what keeps their transcripts
// identical. The page window itself is chosen by the clients (see
// webview-ui/src/context/ExtensionStateContext.tsx and
// remote-ui/src/components/TaskPanel.tsx, which mirror these constants).

/** Rows at the end of the transcript served verbatim (the live tail). */
export const LIVE_TAIL_ROWS = 200
/** Max characters of a history row's `text` before head/tail elision. */
export const HISTORY_TEXT_LIMIT_CHARS = 8_000
/** Max characters of a history row's `reasoning` (thinking) block. */
export const HISTORY_REASONING_LIMIT_CHARS = 2_000

/**
 * 1x1 transparent SVG standing in for an attachment that was elided from a
 * history page. A data URL (not `undefined`) keeps `images.length` intact.
 */
export const HISTORY_IMAGE_PLACEHOLDER =
	"data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiI+PHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2IiBmaWxsPSIjODg4IiBvcGFjaXR5PSIuMjUiLz48L3N2Zz4="

/** Head/tail elide `text`, keeping both ends (the interesting parts of a log). */
function elideMiddle(text: string, limit: number, unit: string): string {
	if (text.length <= limit) {
		return text
	}
	const head = Math.ceil(limit / 2)
	const tail = Math.max(0, limit - head)
	const elided = text.length - head - tail
	return (
		text.slice(0, head) +
		`\n[... ${elided} ${unit} elided from this page; the full text is in the session file ...]\n` +
		text.slice(text.length - tail)
	)
}

/**
 * Shape one history row for the wire. Pure and idempotent: an already-shaped
 * row is returned unchanged (the marker is inside the limit), so a row fetched
 * twice does not get elided twice.
 */
export function shrinkHistoryMessage(message: ClineMessage): ClineMessage {
	let changed = false
	const next: ClineMessage = { ...message }

	if (typeof next.text === "string" && next.text.length > HISTORY_TEXT_LIMIT_CHARS) {
		next.text = elideMiddle(next.text, HISTORY_TEXT_LIMIT_CHARS, "chars")
		changed = true
	}
	if (typeof next.reasoning === "string" && next.reasoning.length > HISTORY_REASONING_LIMIT_CHARS) {
		next.reasoning = `${next.reasoning.slice(0, HISTORY_REASONING_LIMIT_CHARS)}\n[... reasoning truncated ...]`
		changed = true
	}
	if (Array.isArray(next.images) && next.images.some((image) => image.length > HISTORY_IMAGE_PLACEHOLDER.length)) {
		next.images = next.images.map(() => HISTORY_IMAGE_PLACEHOLDER)
		changed = true
	}

	return changed ? next : message
}

/**
 * Shape a page of rows whose first row is at absolute index `startIndex` in a
 * transcript of `messageCount` rows: rows older than the live tail are shrunk,
 * the tail is served verbatim.
 */
export function shapeTranscriptPage(messages: ClineMessage[], startIndex: number, messageCount: number): ClineMessage[] {
	const historyEnd = Math.max(0, messageCount - LIVE_TAIL_ROWS)
	if (startIndex >= historyEnd) {
		return messages
	}
	return messages.map((message, offset) => (startIndex + offset < historyEnd ? shrinkHistoryMessage(message) : message))
}
