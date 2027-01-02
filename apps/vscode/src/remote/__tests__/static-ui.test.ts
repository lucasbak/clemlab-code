import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { gzipStaticFile, readStaticUiFile, wantsGzip } from "../static-ui"

function makeUi(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "clemlab-ui-"))
	mkdirSync(path.join(dir, "assets"))
	writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Clemlab Code</title>")
	writeFileSync(path.join(dir, "assets", "app.js"), "console.log(1)")
	writeFileSync(path.join(dir, "assets", "app.css"), "body{}")
	writeFileSync(path.join(dir, "assets", "logo.svg"), "<svg/>")
	return dir
}

describe("readStaticUiFile", () => {
	it("maps / to index.html and serves assets with the right content type", async () => {
		const dir = makeUi()
		try {
			const index = await readStaticUiFile(dir, "/")
			expect(index?.contentType).toContain("text/html")
			expect(index?.body.toString()).toContain("Clemlab Code")

			const js = await readStaticUiFile(dir, "/assets/app.js")
			expect(js?.contentType).toContain("javascript")

			const css = await readStaticUiFile(dir, "/assets/app.css")
			expect(css?.contentType).toContain("text/css")

			const svg = await readStaticUiFile(dir, "/assets/logo.svg")
			expect(svg?.contentType).toBe("image/svg+xml")
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("serves the app shell for the /chat alias", async () => {
		const dir = makeUi()
		try {
			const chat = await readStaticUiFile(dir, "/chat")
			expect(chat?.contentType).toContain("text/html")
			expect(chat?.body.toString()).toContain("Clemlab Code")

			const chatSlash = await readStaticUiFile(dir, "/chat/")
			expect(chatSlash?.body.toString()).toContain("Clemlab Code")

			// Only the exact alias is an entry point; deeper paths stay 404s.
			expect(await readStaticUiFile(dir, "/chat/extra")).toBeNull()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("returns null for missing files and blocks path traversal", async () => {
		const dir = makeUi()
		const secretName = `${path.basename(dir)}-secret.txt`
		const secretPath = path.join(dir, "..", secretName)
		writeFileSync(secretPath, "top secret")
		try {
			expect(await readStaticUiFile(dir, "/assets/missing.js")).toBeNull()
			expect(await readStaticUiFile(dir, "/assets")).toBeNull()
			expect(await readStaticUiFile(dir, `/../${secretName}`)).toBeNull()
			expect(await readStaticUiFile(dir, `/%2e%2e/${secretName}`)).toBeNull()
			expect(await readStaticUiFile(dir, `/assets/../../${secretName}`)).toBeNull()
			expect(await readStaticUiFile(dir, "/%E0%A4%A")).toBeNull()
		} finally {
			rmSync(secretPath, { force: true })
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("gives each file a validator that moves when the file does", async () => {
		const dir = makeUi()
		try {
			const first = await readStaticUiFile(dir, "/assets/app.js")
			expect(first?.etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
			expect(first?.etag).toBe((await readStaticUiFile(dir, "/assets/app.js"))?.etag)

			writeFileSync(path.join(dir, "assets", "app.js"), "console.log(2) // a new build")
			const rebuilt = await readStaticUiFile(dir, "/assets/app.js")
			expect(rebuilt?.etag).not.toBe(first?.etag)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

describe("wantsGzip", () => {
	const big = (contentType: string) => ({ body: Buffer.alloc(4_096, "a"), contentType, etag: '"1-1"', path: "/x" })

	it("deflates a large text body for a client that accepts gzip", () => {
		expect(wantsGzip("gzip, deflate, br", big("text/javascript; charset=utf-8"))).toBe(true)
		expect(wantsGzip("br, gzip;q=0.8", big("text/css; charset=utf-8"))).toBe(true)
		expect(wantsGzip("gzip", big("application/json; charset=utf-8"))).toBe(true)
	})

	it("leaves it alone when the client does not accept gzip or the body is not worth it", () => {
		expect(wantsGzip(undefined, big("text/javascript"))).toBe(false)
		expect(wantsGzip("identity", big("text/javascript"))).toBe(false)
		expect(wantsGzip("gzip;q=0", big("text/javascript"))).toBe(false)
		expect(wantsGzip("gzip", big("image/png"))).toBe(false)
		expect(wantsGzip("gzip", big("font/woff2"))).toBe(false)
		expect(wantsGzip("gzip", { body: Buffer.from("body{}"), contentType: "text/css", etag: '"1-1"', path: "/y" })).toBe(false)
	})
})

describe("gzipStaticFile", () => {
	it("returns the deflated body, cached per file version", async () => {
		const dir = makeUi()
		const source = `console.log(${'"a"'.repeat(2_000)})`
		writeFileSync(path.join(dir, "assets", "big.js"), source)
		try {
			const file = await readStaticUiFile(dir, "/assets/big.js")
			expect(file).not.toBeNull()
			if (!file) {
				return
			}
			const first = await gzipStaticFile(file)
			expect(gunzipSync(first).toString("utf8")).toBe(source)
			expect(first.length).toBeLessThan(file.body.length)

			// Same version: the same cached buffer comes back, not a new deflate run.
			expect(await gzipStaticFile(file)).toBe(first)

			// A rebuilt file moves the validator and is deflated again.
			writeFileSync(path.join(dir, "assets", "big.js"), `${source}\n// rebuilt`)
			const rebuilt = await readStaticUiFile(dir, "/assets/big.js")
			expect(rebuilt?.etag).not.toBe(file.etag)
			if (rebuilt) {
				const next = await gzipStaticFile(rebuilt)
				expect(next).not.toBe(first)
				expect(gunzipSync(next).toString("utf8")).toBe(`${source}\n// rebuilt`)
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
