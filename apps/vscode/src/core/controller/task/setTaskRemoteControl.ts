import { Empty } from "@shared/proto/cline/common"
import { SetTaskRemoteControlRequest } from "@shared/proto/cline/task"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Turns one conversation's remote-control switch on or off: whether paired
 * remote devices may see and control that conversation. Host-only — the RPC is
 * deliberately absent from the remote allowlist, so a paired device can never
 * share a conversation on its own.
 */
export async function setTaskRemoteControl(controller: Controller, request: SetTaskRemoteControlRequest): Promise<Empty> {
	try {
		await controller.setRemoteControlEnabled(request.taskId || undefined, request.enabled)
		return Empty.create()
	} catch (error) {
		Logger.error("Error in setTaskRemoteControl:", error)
		throw error
	}
}
