import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { readStaticUiFile } from "../static-ui"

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
})
