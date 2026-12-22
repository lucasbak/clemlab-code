import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."
import { sendChatButtonClickedEvent } from "../ui/subscribeToChatButtonClicked"

/**
 * Focuses an open task tab. A live session only changes focus — the tab it
 * leaves keeps running in the background. A tab whose session already ended is
 * reopened from history instead.
 */
export async function focusTask(controller: Controller, request: StringRequest): Promise<Empty> {
	try {
		await controller.focusTask(request.value)
		await sendChatButtonClickedEvent()
		return Empty.create()
	} catch (error) {
		Logger.error("Error in focusTask:", error)
		throw error
	}
}
