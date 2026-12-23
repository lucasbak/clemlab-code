import { EmptyRequest } from "@shared/proto/cline/common"
import { ClineMessage } from "@shared/proto/cline/ui"
import { Logger } from "@/shared/services/Logger"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"

// Keep track of active partial message subscriptions (gRPC streams)
const activePartialMessageSubscriptions = new Set<StreamingResponseHandler<ClineMessage>>()
/**
 * The view each subscription belongs to (undefined = the default view: the
 * sidebar, which keeps receiving every conversation's partials and fences the
 * ones it left by epoch). A view-bound subscription — an editor-tab panel —
 * only receives partials for the conversation that view is showing, so another
 * tab's streaming rows never land in its transcript.
 */
const subscriptionViews = new Map<StreamingResponseHandler<ClineMessage>, string>()
let controllerRef: Controller | undefined

/** True when the view is showing `sessionId` (the conversation the partial belongs to). */
function viewShowsConversation(viewId: string, sessionId: string | undefined): boolean {
	const controller = controllerRef
	if (!controller || !sessionId) {
		return false
	}
	try {
		return controller.runInView(viewId, () => controller.task?.taskId) === sessionId
	} catch {
		return false
	}
}

// Keep track of callback-based subscriptions (for CLI and other non-gRPC consumers)
type PartialMessageCallback = (message: ClineMessage) => void
const callbackSubscriptions = new Set<PartialMessageCallback>()

/**
 * Subscribe to partial message events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToPartialMessage(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<ClineMessage>,
	requestId?: string,
): Promise<void> {
	controllerRef = controller
	// Add this subscription to the active subscriptions
	activePartialMessageSubscriptions.add(responseStream)
	const viewId = controller.currentViewId?.()
	if (viewId) {
		subscriptionViews.set(responseStream, viewId)
	}

	// Register cleanup when the connection is closed
	const cleanup = () => {
		activePartialMessageSubscriptions.delete(responseStream)
		subscriptionViews.delete(responseStream)
	}

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "partial_message_subscription" }, responseStream)
	}
}

/**
 * Send a partial message event to all active subscribers
 * @param partialMessage The ClineMessage to send
 * @param sessionId The conversation the message belongs to. A view-bound
 *   subscriber (an editor-tab panel) only receives its own conversation's rows;
 *   without it those subscribers are skipped rather than fed another tab's rows.
 */
export async function sendPartialMessageEvent(partialMessage: ClineMessage, sessionId?: string): Promise<void> {
	// FIRE-AND-FORGET: do NOT await delivery to the webview. The webview can be hidden,
	// reloaded, or closed, and VSCode's postMessage may hang or resolve false; awaiting it
	// could stall the backend's turn loop on a dead consumer. Correctness does not depend on
	// any single delivery arriving — the webview is a convergent replica that merges by id/seq
	// and reconciles from full state.
	for (const responseStream of activePartialMessageSubscriptions) {
		const viewId = subscriptionViews.get(responseStream)
		if (viewId && !viewShowsConversation(viewId, sessionId)) {
			continue
		}
		responseStream(
			partialMessage,
			false, // Not the last message
		).catch((error) => {
			Logger.error("Error sending partial message event:", error)
			// Remove the subscription if there was an error
			activePartialMessageSubscriptions.delete(responseStream)
		})
	}

	// Send to callback subscribers (synchronous)
	for (const callback of callbackSubscriptions) {
		try {
			callback(partialMessage)
		} catch (error) {
			Logger.error("Error in partial message callback:", error)
		}
	}
}
