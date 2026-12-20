import type { GrpcResponse } from "@/shared/ExtensionMessage"
import type { GrpcCancel, GrpcRequest } from "@/shared/WebviewMessage"

/** Wire protocol version for the Clemlab Code remote bridge. */
export const REMOTE_PROTOCOL_VERSION = 1

/** Maximum size of a single WebSocket frame accepted by the bridge (bytes). */
export const REMOTE_MAX_FRAME_BYTES = 8 * 1024 * 1024

/** Maximum size of a pairing HTTP request body (bytes). */
export const REMOTE_MAX_PAIR_BODY_BYTES = 4 * 1024

/**
 * Maximum size of a file uploaded from a remote device (bytes). Uploads land on
 * the host's disk (they are handed to the SDK as `files` / `images`, which reads
 * them from there), so this is a disk/bandwidth guard, not a memory one — the
 * body is streamed to a temp buffer with this cap.
 */
export const REMOTE_MAX_UPLOAD_BYTES = 32 * 1024 * 1024

/** What the host did with an uploaded file. */
export interface UploadResponse {
	/** Absolute path of the stored file ON THE HOST (pass as `files` to the SDK). */
	path: string
	/** Original file name (sanitized). */
	name: string
	size: number
	/** `image` when the host also inlined a data URL the UI can preview/send. */
	kind: "image" | "file"
	mime?: string
	/** `data:<mime>;base64,…` for images small enough to inline. */
	dataUrl?: string
}

export type RemoteErrorCode = "unauthorized" | "forbidden" | "bad_request" | "internal_error"

/** Messages sent by the remote client to the extension host. */
export type RemoteClientMessage =
	| { type: "hello"; token: string }
	| { type: "grpc_request"; grpc_request: GrpcRequest }
	| { type: "grpc_request_cancel"; grpc_request_cancel: GrpcCancel }
	| { type: "ping" }

/** Messages sent by the extension host to the remote client. */
export type RemoteServerMessage =
	| {
			type: "welcome"
			protocolVersion: number
			deviceId: string
			deviceName: string
			serverVersion: string
	  }
	| { type: "grpc_response"; grpc_response: GrpcResponse }
	| { type: "error"; code: RemoteErrorCode; message: string }
	| { type: "pong" }

/** Body of `POST /pair`. */
export interface PairRequest {
	code: string
	deviceName?: string
}

/** Response of `POST /pair` on success. */
export interface PairResponse {
	token: string
	deviceId: string
	deviceName: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Parses and validates a client frame. Returns null for anything malformed so
 * the caller can answer with a `bad_request` error without trusting the input.
 */
export function parseClientMessage(raw: string): RemoteClientMessage | null {
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		return null
	}
	if (!isRecord(parsed) || typeof parsed.type !== "string") {
		return null
	}
	switch (parsed.type) {
		case "hello": {
			if (typeof parsed.token !== "string" || parsed.token.length === 0) {
				return null
			}
			return { type: "hello", token: parsed.token }
		}
		case "ping":
			return { type: "ping" }
		case "grpc_request": {
			const request = parsed.grpc_request
			if (!isRecord(request)) {
				return null
			}
			if (typeof request.service !== "string" || typeof request.method !== "string") {
				return null
			}
			if (typeof request.request_id !== "string" || request.request_id.length === 0) {
				return null
			}
			if (typeof request.is_streaming !== "boolean") {
				return null
			}
			return {
				type: "grpc_request",
				grpc_request: {
					service: request.service,
					method: request.method,
					message: request.message,
					request_id: request.request_id,
					is_streaming: request.is_streaming,
				},
			}
		}
		case "grpc_request_cancel": {
			const cancel = parsed.grpc_request_cancel
			if (!isRecord(cancel) || typeof cancel.request_id !== "string" || cancel.request_id.length === 0) {
				return null
			}
			return { type: "grpc_request_cancel", grpc_request_cancel: { request_id: cancel.request_id } }
		}
		default:
			return null
	}
}

/** Validates a `POST /pair` body. */
export function parsePairRequest(value: unknown): PairRequest | null {
	if (!isRecord(value) || typeof value.code !== "string" || value.code.length === 0) {
		return null
	}
	const deviceName = typeof value.deviceName === "string" ? value.deviceName.slice(0, 120) : undefined
	return { code: value.code, deviceName }
}
