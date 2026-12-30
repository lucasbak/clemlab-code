/**
 * Wire contract of the platform's Clemlab Code sessions (P1a).
 *
 * The extension dials out to the platform: `POST /code/v1/sessions` registers a
 * conversation the extension hosts, `GET /code/v1/sessions` lists the caller's
 * own, and `WS /code/v1/tunnel` is the machine's single connection. Every call
 * carries the personal access token from the platform sign-in (ADR-0035) as
 * `Authorization: Bearer …`; the platform checks the `code:use` scope and that
 * `clemlab-code` is an approved, enabled IDE client.
 *
 * The loop and its tools stay on the workstation (executor `local`): the
 * platform holds the registry and, from P1b, the transcript mirror.
 */

/** Paths on the platform origin. */
export const CODE_SESSIONS_PATH = "/code/v1/sessions"
export const CODE_TUNNEL_PATH = "/code/v1/tunnel"

/** The platform sign-in (ADR-0035): the dashboard's consent page and its code exchange. */
export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize"
export const OAUTH_TOKEN_PATH = "/oauth/token"

/** The scope the session routes and the tunnel require on the personal access token. */
export const CODE_SCOPE = "code:use"

/** The client id the platform's registry knows the extension by (ADR-0027 D7, ADR-0035). */
export const CODE_CLIENT_ID = "clemlab-code"

export type CodeSessionStatus = "open" | "closed"
export type CodeExecutor = "local" | "hosted"

/** Body of `POST /code/v1/sessions`: the conversation as the extension sees it now. */
export interface CodeSessionRegistration {
	/** The task id the conversation is addressed by (its chat reference on the platform). */
	chat_ref: string
	machine_id: string
	machine_label: string
	workspace: string
	title: string
	status: CodeSessionStatus
	executor?: CodeExecutor
	message_count?: number
}

/** A session as the platform answers it. */
export interface CodeSession {
	id: string
	conversation_id: string
	chat_ref: string
	machine_id: string
	machine_label: string
	workspace: string
	title: string
	status: CodeSessionStatus
	executor: CodeExecutor
	message_count: number
	mirror_seq: number
	mirrored_at: string | null
	last_seen_at: string
	created_at: string
	/** True when the machine holding the session has a tunnel open right now. */
	live: boolean
}

/** Frames the extension sends on the tunnel. */
export type TunnelClientMessage =
	| { type: "hello"; machine_id: string; label: string; platform?: string; version?: string; relay?: boolean }
	| { type: "ping"; n: number }
	| { type: "pong"; n?: number }
	| { type: "mirror"; chat_ref: string; messages: MirroredMessage[] }
	/** P2a: the extension accepts a client the platform is relaying to it. */
	| { type: "relay_open_ok"; conn_id: string }
	/** P2a: the extension will not serve this client (`relay_disabled`, `too_many_sessions`, `bad_client_id`). */
	| { type: "relay_refused"; conn_id: string; reason: string }
	/** P2a: one frame of the remote bridge protocol, for the client `conn_id`. */
	| { type: "relay_frame"; conn_id: string; frame: Record<string, unknown> }
	/** P2a: the extension closed a relayed client. */
	| { type: "relay_close"; conn_id: string; code?: number; reason?: string }
	/** P2b (ADR-0038): the host stored a platform client's attachment; `upload` is the bridge's own UploadResponse. */
	| { type: "relay_upload_ok"; req_id: string; upload: Record<string, unknown> }
	/** P2b (ADR-0038): the host would not store it (`message` says why). */
	| { type: "relay_upload_error"; req_id: string; message: string }
	/** P2b (ADR-0039): the user should be notified — the platform fans it out over Web Push to their browsers. */
	| { type: "notify"; kind?: string; title: string; body: string; tag?: string; chat_ref?: string }

/** Frames the platform sends on the tunnel. */
export type TunnelServerMessage =
	| { type: "welcome"; heartbeat_s: number; machine_id: string }
	| { type: "pong"; n?: number }
	| { type: "mirrored"; chat_ref: string; up_to_seq: number; stored: number }
	/** P2a: a platform client wants to drive this machine through the tunnel. */
	| { type: "relay_open"; conn_id: string; client_id: string; client_name: string; protocol?: number }
	/** P2a: one frame of the remote bridge protocol from that client. */
	| { type: "relay_frame"; conn_id: string; frame: Record<string, unknown> }
	/** P2a: the client is gone (closed, or the platform's own limit closed it). */
	| { type: "relay_close"; conn_id: string; code?: number; reason?: string }
	| { type: "error"; error: string; detail?: string }

/** The roles a mirrored transcript row can carry. */
export type MirrorRole = "user" | "assistant" | "tool" | "system"

/** One message of the transcript mirror (P1b): the sequence number is the extension's, in transcript order. */
export interface MirroredMessage {
	seq: number
	role: MirrorRole
	content: string
	truncated?: boolean
}

/** A mirrored message is cut at 64 KiB of text; the platform's own check is the same number. */
export const MIRROR_MAX_CHARS = 65536

/** Messages per `mirror` frame: a batch stays well under the platform's frame limit. */
export const MIRROR_BATCH = 10
