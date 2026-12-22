/**
 * Wire types shared with the extension's `src/remote/protocol.ts`. Frames use
 * the same `grpc_request` / `grpc_response` envelope as the VS Code webview so
 * the bridge can forward straight into the existing ProtoBus handlers.
 */

export const REMOTE_PROTOCOL_VERSION = 1

export type RemoteErrorCode = "unauthorized" | "forbidden" | "bad_request" | "internal_error"

export interface GrpcRequest {
	service: string
	method: string
	message: unknown
	request_id: string
	is_streaming: boolean
}

export interface GrpcResponse {
	message?: any
	error?: string
	request_id: string
	is_streaming?: boolean
	sequence_number?: number
}

export type RemoteClientMessage =
	| { type: "hello"; token: string }
	| { type: "grpc_request"; grpc_request: GrpcRequest }
	| { type: "grpc_request_cancel"; grpc_request_cancel: { request_id: string } }
	| { type: "ping" }
	/** Whether the app is on screen; the host suppresses push while a device is visible. */
	| { type: "presence"; visible: boolean }

export type RemoteServerMessage =
	| {
			type: "welcome"
			protocolVersion: number
			deviceId: string
			deviceName: string
			serverVersion: string
			/** VAPID public key for Web Push; absent when the host has no push service. */
			pushPublicKey?: string
	  }
	| { type: "grpc_response"; grpc_response: GrpcResponse }
	| { type: "error"; code: RemoteErrorCode; message: string }
	| { type: "pong" }

export interface PairResponse {
	token: string
	deviceId: string
	deviceName: string
}

/** Numeric enum values from `proto/cline/state.proto` (`PlanActMode`). */
export const PlanActMode = {
	PLAN: 0,
	ACT: 1,
} as const
