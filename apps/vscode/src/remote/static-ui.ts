import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { gzip } from "node:zlib"

const gzipAsync = promisify(gzip)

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
	/**
	 * Validator of the file's content: its size and modification time. Changes
	 * whenever the file does, so a client that sends it back in `If-None-Match`
	 * is answered 304 and skips the body.
	 */
	etag: string
	/** Absolute path of the file, used to key the compressed-body cache. Never sent to a client. */
	path: string
}

/** Below this size deflate's own framing costs more than it saves. */
const GZIP_MIN_BYTES = 512

/**
 * Content types worth deflating. Text, JSON and SVG compress several times
 * over (the remote UI bundle is ~400 KB of JS and ~123 KB gzipped); images and
 * woff2 are already compressed and are left alone.
 */
const COMPRESSIBLE = /^(?:text\/|application\/json|application\/manifest\+json|image\/svg\+xml)/

/**
 * Compressed bodies, keyed by resolved path and invalidated by the validator:
 * a page load asks for the same bundle again, and deflating ~400 KB on every
 * uncached request would be paid in the extension host for nothing.
 */
const gzipCache = new Map<string, { etag: string; body: Buffer }>()
/** Far more than the handful of files a built remote UI holds. */
const GZIP_CACHE_LIMIT = 32

/**
 * Whether a response for `file` may be sent gzipped: the client must accept it,
 * the content type must be one that deflates, and the body must be worth it.
 */
export function wantsGzip(acceptEncoding: string | undefined, file: StaticFile): boolean {
	if (!acceptEncoding || file.body.length < GZIP_MIN_BYTES || !COMPRESSIBLE.test(file.contentType)) {
		return false
	}
	// "gzip, deflate, br", "gzip;q=0" (refused), "br, gzip;q=0.8"
	return acceptEncoding.split(",").some((part) => {
		const [name, ...params] = part.trim().toLowerCase().split(";")
		if (name.trim() !== "gzip") {
			return false
		}
		const quality = params.map((param) => param.trim()).find((param) => param.startsWith("q="))
		return quality === undefined || Number(quality.slice(2)) > 0
	})
}

/**
 * The gzip body of `file`, computed once per version of the file: the cache is
 * keyed by path and dropped when the validator moves on.
 */
export async function gzipStaticFile(file: StaticFile): Promise<Buffer> {
	const cached = gzipCache.get(file.path)
	if (cached && cached.etag === file.etag) {
		return cached.body
	}
	const body = await gzipAsync(file.body)
	gzipCache.set(file.path, { etag: file.etag, body })
	if (gzipCache.size > GZIP_CACHE_LIMIT) {
		const oldest = gzipCache.keys().next().value
		if (oldest !== undefined) {
			gzipCache.delete(oldest)
		}
	}
	return body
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
		return {
			body,
			contentType: CONTENT_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
			// mtime + size, as a web server writes it: cheap, and a rebuild or an
			// extension update moves it.
			etag: `"${Math.floor(info.mtimeMs).toString(16)}-${info.size.toString(16)}"`,
			path: target,
		}
	} catch {
		return null
	}
}
