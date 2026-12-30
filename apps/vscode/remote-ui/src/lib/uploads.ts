/**
 * File uploads from the remote UI to the host.
 *
 * The extension (and the SDK that reads attachments) runs on the host machine,
 * so an attachment is uploaded over the bridge's HTTPS origin and stored on the
 * host's disk. The response carries the absolute host path, which the UI then
 * sends as `files` in `newTask` / `askResponse`; images also come back as a
 * data URL so they can be previewed and sent as `images`.
 */

export interface UploadedFile {
	/** Stable id for React keys and removal. */
	id: string
	name: string
	size: number
	kind: "image" | "file"
	/** Absolute path ON THE HOST (sent to the SDK as `files`). */
	path: string
	mime?: string
	/** `data:<mime>;base64,…` for images small enough to inline. */
	dataUrl?: string
}

export interface UploadResponseBody {
	path: string
	name: string
	size: number
	kind: "image" | "file"
	mime?: string
	dataUrl?: string
}

/**
 * Uploads one file to the host. Local mode: the bridge's `/upload` on the host's own
 * listener. Platform mode (ADR-0038): the dashboard's `/code/app/upload`, which adds
 * the session's credential and has the platform carry the bytes down the tunnel to the
 * same host path — `machineId` names the machine to send it to. Throws with a readable message.
 */
export async function uploadFile(baseUrl: string, token: string, file: File, machineId?: string): Promise<UploadedFile> {
	const query = machineId ? `?machine_id=${encodeURIComponent(machineId)}` : ""
	const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/upload${query}`, {
		method: "POST",
		headers: {
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			"Content-Type": file.type || "application/octet-stream",
			// Header values must be ISO-8859-1: the name is URI-encoded and decoded on the host.
			"X-File-Name": encodeURIComponent(file.name),
		},
		body: file,
	})
	const payload = (await response.json().catch(() => null)) as (UploadResponseBody & { message?: string }) | null
	if (!response.ok || !payload?.path) {
		throw new Error(payload?.message || `Upload failed (${response.status})`)
	}
	return {
		id: `${payload.path}-${Date.now()}`,
		name: payload.name,
		size: payload.size,
		kind: payload.kind,
		path: payload.path,
		mime: payload.mime,
		dataUrl: payload.dataUrl,
	}
}

/** Splits uploaded attachments into the `files` / `images` arrays the SDK expects. */
export function splitAttachments(files: UploadedFile[]): { files: string[]; images: string[] } {
	const paths: string[] = []
	const images: string[] = []
	for (const file of files) {
		if (file.kind === "image" && file.dataUrl) {
			images.push(file.dataUrl)
			continue
		}
		// Everything else (including an image too large to inline) is handed over
		// by path: the SDK reads it from the host's disk.
		paths.push(file.path)
	}
	return { files: paths, images }
}

/** Compact human size for attachment chips ("12 KB", "3.4 MB"). */
export function formatFileSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`
	}
	if (bytes < 1024 * 1024) {
		return `${Math.round(bytes / 1024)} KB`
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
