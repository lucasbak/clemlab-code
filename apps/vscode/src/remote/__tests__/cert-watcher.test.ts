import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { watchCertificateFiles } from "../cert-watcher"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("watchCertificateFiles", () => {
	it("fires when a watched PEM changes and stops firing after close", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "clemlab-certwatch-"))
		try {
			const certPath = path.join(dir, "fullchain.pem")
			const keyPath = path.join(dir, "privkey.pem")
			writeFileSync(certPath, "cert-1")
			writeFileSync(keyPath, "key-1")

			let calls = 0
			const watcher = watchCertificateFiles(
				[certPath, keyPath],
				() => {
					calls++
				},
				{ intervalMs: 25, debounceMs: 25 },
			)

			await sleep(150)
			expect(calls).toBe(0)

			writeFileSync(keyPath, "key-2")
			await sleep(400)
			expect(calls).toBeGreaterThanOrEqual(1)

			const seen = calls
			watcher.close()
			writeFileSync(certPath, "cert-2")
			await sleep(400)
			expect(calls).toBe(seen)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
