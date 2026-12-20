import crypto from "node:crypto"
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import type { UploadResponse } from "./protocol"

/** Images larger than this are stored for the model but not inlined as a data URL. */
const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024
/** Uploads older than this are pruned opportunistically. */
const UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_NAME_LENGTH = 120

/**
 * Makes an uploaded file name safe to use as a path segment: keeps only the
 * basename, drops control characters and anything that could traverse (`..`,
 * separators, NUL), and bounds the length while keeping the extension.
 */
export function sanitizeUploadName(raw: string | undefined): string {
	const base = (raw ?? "").split(/[\\/]/).pop() ?? ""
	// biome-ignore lint/suspicious/noControlCharactersInRegex: deliberately stripping control characters
	const cleaned = base
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.replace(/^\.+/, "")
		.trim()
	const safe = cleaned.replace(/[^A-Za-z0-9._-]+/g, "_")
	if (!safe) {
		return "file"
	}
	if (safe.length <= MAX_NAME_LENGTH) {
		return safe
	}
	const ext = path.extname(safe).slice(0, 16)
	return `${safe.slice(0, MAX_NAME_LENGTH - ext.length)}${ext}`
}

/**
 * Stores an uploaded file under `dir` and describes it for the client.
 *
 * Files are kept on the host because that is where the extension runs: the SDK
 * reads `userFiles` from disk when it builds the turn, and `images` are data
 * URLs. An image is therefore returned twice — its path and, when small enough,
 * an inline data URL the browser can preview and send as an image block.
 */
export async function storeUpload(options: {
	dir: string
	name: string | undefined
	body: Buffer
	mime?: string
}): Promise<UploadResponse> {
	const name = sanitizeUploadName(options.name)
	const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`
	const fileName = `${id}-${name}`
	await mkdir(options.dir, { recursive: true })
	const target = path.join(options.dir, fileName)
	await writeFile(target, options.body)
	await pruneUploads(options.dir).catch(() => 0)

	const mime = normalizeMime(options.mime, name)
	const isImage = mime.startsWith("image/")
	return {
		path: target,
		name,
		size: options.body.length,
		kind: isImage ? "image" : "file",
		...(mime ? { mime } : {}),
		...(isImage && options.body.length <= MAX_INLINE_IMAGE_BYTES
			? { dataUrl: `data:${mime};base64,${options.body.toString("base64")}` }
			: {}),
	}
}

/** Deletes uploads older than the retention window. Returns how many were removed. */
export async function pruneUploads(dir: string, now = Date.now()): Promise<number> {
	let removed = 0
	const entries = await readdir(dir).catch(() => [])
	for (const entry of entries) {
		const file = path.join(dir, entry)
		try {
			const info = await stat(file)
			if (info.isFile() && now - info.mtimeMs > UPLOAD_TTL_MS) {
				await unlink(file)
				removed++
			}
		} catch {
			// already gone / not removable — the next pass retries
		}
	}
	return removed
}

const EXTENSION_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".pdf": "application/pdf",
	".json": "application/json",
	".txt": "text/plain",
	".md": "text/markdown",
	".csv": "text/csv",
	".log": "text/plain",
}

function normalizeMime(raw: string | undefined, name: string): string {
	const value = (raw ?? "").split(";")[0].trim().toLowerCase()
	if (value && value !== "application/octet-stream") {
		return value
	}
	return EXTENSION_MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream"
}
