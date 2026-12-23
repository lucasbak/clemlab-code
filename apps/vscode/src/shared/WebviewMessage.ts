/**
 * Host-side commands the chat webview may invoke with a `host_command` message.
 * Kept in shared code so the webview bundle can post the same ids without
 * importing host modules (which would drag in `vscode`).
 */
export const HostCommands = {
	/** Open the remote-control "Pair a device" QR panel. */
	RemotePair: "clemlab-code.remote.pair",
} as const

export type HostCommandId = (typeof HostCommands)[keyof typeof HostCommands]

export interface WebviewMessage {
	type: "grpc_request" | "grpc_request_cancel" | "host_command"
	grpc_request?: GrpcRequest
	grpc_request_cancel?: GrpcCancel
	/** Command id for `host_command` messages. The host accepts only `HostCommands` values. */
	command?: HostCommandId
}

export type GrpcRequest = {
	service: string
	method: string
	message: any // JSON serialized protobuf message
	request_id: string // For correlating requests and responses
	is_streaming: boolean // Whether this is a streaming request
	/**
	 * The webview window this request came from. Absent (and always absent for
	 * paired remote devices) = the default view, which shows the host's focused
	 * task; an editor-tab panel sends its own id and acts on its own conversation.
	 */
	view_id?: string
}

export type GrpcCancel = {
	request_id: string // ID of the request to cancel
}

export type ClineAskResponse = "yesButtonClicked" | "noButtonClicked" | "messageResponse"

export type ClineCheckpointRestore = "task" | "workspace" | "taskAndWorkspace"

export type TaskFeedbackType = "thumbs_up" | "thumbs_down"
