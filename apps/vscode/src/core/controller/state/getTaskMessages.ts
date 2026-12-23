import { GetTaskMessagesRequest, GetTaskMessagesResponse } from "@shared/proto/cline/state"
import { convertClineMessageToProto } from "@shared/proto-conversions/cline-message"
import { Controller } from "../index"
import { shapeTranscriptPage } from "./transcript-page"

// Paging limits for the incremental transcript sync. The webview fetches the
// transcript in pages when a State snapshot omits it (messages_omitted).
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 2_000

/**
 * Returns the current task's transcript, optionally only the messages newer
 * than `from_seq`, so clients can sync incrementally instead of receiving the
 * whole transcript in every state snapshot.
 *
 * The task must already be open (TaskService.showTaskWithId) — messages of
 * arbitrary historical tasks are not loaded here; the webview always opens a
 * task first, which makes it current and bumps the epoch.
 */
export async function getTaskMessages(controller: Controller, request: GetTaskMessagesRequest): Promise<GetTaskMessagesResponse> {
	const task = controller.task
	const currentTaskId = task?.taskId

	if (request.taskId && request.taskId !== currentTaskId) {
		throw new Error(`Task not loaded: ${request.taskId}. Open it with showTaskWithId first.`)
	}

	const allMessages = task?.messageStateHandler?.getClineMessages?.() ?? []
	const epoch = controller.currentMessageEpoch ?? 0

	const fromSeq = Number(request.fromSeq) || 0
	const offset = Math.max(0, Number(request.offset) || 0)
	const requestedLimit = Number(request.limit) || 0
	const limit = requestedLimit > 0 ? Math.min(requestedLimit, MAX_LIMIT) : DEFAULT_LIMIT

	// Unstamped (legacy) messages have no seq; from_seq = 0 means "everything",
	// which is also the path that must include them.
	const filtered = fromSeq > 0 ? allMessages.filter((message) => (message.seq ?? 0) > fromSeq) : allMessages
	// A history page (from_seq = 0) is shaped for display: rows older than the
	// live tail are elided so a page stays small even when the session holds tens
	// of megabytes of tool output and screenshots. A delta (from_seq > 0) only
	// carries new rows, which are always part of the live tail.
	const page = filtered.slice(offset, offset + limit)
	const shaped = fromSeq > 0 ? page : shapeTranscriptPage(page, offset, allMessages.length)

	return GetTaskMessagesResponse.create({
		epoch,
		messageCount: allMessages.length,
		messages: shaped.map(convertClineMessageToProto),
		hasMore: offset + page.length < filtered.length,
	})
}
