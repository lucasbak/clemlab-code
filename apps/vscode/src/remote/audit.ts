import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { Logger } from "@/shared/services/Logger"

export type RemoteAuditEvent =
	| "pair_code_issued"
	| "pair"
	| "pair_failed"
	| "connect"
	| "disconnect"
	| "auth_failed"
	| "rpc"
	| "rpc_denied"
	| "cancel"
	| "revoke"
	| "upload"
	| "upload_denied"
	| "push_subscribe"
	| "push_unsubscribe"

const MAX_EXCERPT_CHARS = 200

/** Truncates a value to a short single-line excerpt for the audit log. */
export function excerpt(value: unknown): string | undefined {
	if (value === undefined || value === null) {
		return undefined
	}
	const text = typeof value === "string" ? value : JSON.stringify(value)
	if (!text) {
		return undefined
	}
	const singleLine = text.replace(/\s+/g, " ").trim()
	return singleLine.length > MAX_EXCERPT_CHARS ? `${singleLine.slice(0, MAX_EXCERPT_CHARS)}…` : singleLine
}

/**
 * Append-only JSONL audit trail of everything a remote device did: pairings,
 * connections, RPCs (with a short excerpt for prompts/approvals), cancels and
 * denials. Written under the extension's global storage so it survives reloads.
 */
export class RemoteAuditLog {
	constructor(readonly filePath: string) {}

	async write(event: RemoteAuditEvent, fields: Record<string, unknown> = {}): Promise<void> {
		const line = `${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`
		try {
			await mkdir(path.dirname(this.filePath), { recursive: true })
			await appendFile(this.filePath, line, "utf8")
		} catch (error) {
			Logger.warn(`[Remote] Failed to write audit log: ${error instanceof Error ? error.message : String(error)}`)
		}
	}
}
