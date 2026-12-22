import { Empty, StringRequest } from "@shared/proto/cline/common"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Closes one task tab: ends that tab's session — and only that tab's session.
 * When the closed tab was the focused one, the controller hands focus to
 * another open tab (or returns the view to idle when it was the last tab).
 */
export async function closeTask(controller: Controller, request: StringRequest): Promise<Empty> {
	try {
		await controller.closeTask(request.value)
		return Empty.create()
	} catch (error) {
		Logger.error("Error in closeTask:", error)
		throw error
	}
}
