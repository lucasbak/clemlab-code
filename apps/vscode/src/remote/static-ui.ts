import { readFile, stat } from "node:fs/promises"
import path from "node:path"

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
}

export interface StaticFile {
	body: Buffer
	contentType: string
}

/**
 * URL paths that serve the single-page app's `index.html`. `"/"` is the bare
 * origin; `"/chat"` is the path Caddy proxies to the bridge in production, so a
 * paired phone can keep `https://host/chat` (and the pairing QR can point there).
 */
const SPA_ENTRY_PATHS = new Set(["/", "/chat", "/chat/"])

/**
 * Resolves a URL path inside the built remote UI directory.
 *
 * `"/"` (and the `/chat` alias) map to `index.html`. Anything that escapes
 * `uiDir` (traversal, absolute paths, malformed escapes) or is not a regular file
 * resolves to `null`, so the caller can answer 404 without leaking filesystem
 * layout.
 */
export async function readStaticUiFile(uiDir: string, pathname: string): Promise<StaticFile | null> {
	let decoded: string
	try {
		decoded = decodeURIComponent(pathname)
	} catch {
		return null
	}
	if (decoded.includes("\0")) {
		return null
	}
	const root = path.resolve(uiDir)
	const relative = (SPA_ENTRY_PATHS.has(decoded) ? "index.html" : decoded).replace(/^\/+/, "")
	if (!relative) {
		return null
	}
	const target = path.resolve(root, relative)
	if (target !== root && !target.startsWith(root + path.sep)) {
		return null
	}
	try {
		const info = await stat(target)
		if (!info.isFile()) {
			return null
		}
		const body = await readFile(target)
		return { body, contentType: CONTENT_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream" }
	} catch {
		return null
	}
}
