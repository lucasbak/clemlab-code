import { afterEach, describe, expect, test } from "bun:test"
import { formatFileSize, splitAttachments, type UploadedFile, uploadFile } from "../uploads"

const originalFetch = globalThis.fetch

afterEach(() => {
	globalThis.fetch = originalFetch
})

describe("uploadFile", () => {
	test("posts the bytes with the device token and decodes the stored path", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = []
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			calls.push({ url, init })
			return new Response(
				JSON.stringify({ path: "/data/remote-uploads/abc-notes.txt", name: "notes.txt", size: 5, kind: "file" }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)
		}) as unknown as typeof fetch

		const file = new File(["hello"], "notes.txt", { type: "text/plain" })
		const uploaded = await uploadFile("https://host:8899/", "tok-123", file)

		expect(calls).toHaveLength(1)
		expect(calls[0].url).toBe("https://host:8899/upload")
		const headers = calls[0].init.headers as Record<string, string>
		expect(headers.Authorization).toBe("Bearer tok-123")
		expect(headers["X-File-Name"]).toBe("notes.txt")
		expect(uploaded.path).toBe("/data/remote-uploads/abc-notes.txt")
		expect(uploaded.kind).toBe("file")
	})

	test("surfaces the host's error message when the upload is rejected", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "unauthorized", message: "Pair this device before uploading files" }), {
				status: 401,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch

		const file = new File(["x"], "a.txt", { type: "text/plain" })
		await expect(uploadFile("https://host:8899", "bad", file)).rejects.toThrow("Pair this device before uploading files")
	})
})

describe("splitAttachments", () => {
	const uploaded = (over: Partial<UploadedFile>): UploadedFile => ({
		id: "1",
		name: "f",
		size: 1,
		kind: "file",
		path: "/host/f",
		...over,
	})

	test("images go in `images` as data URLs, everything else in `files` as paths", () => {
		const split = splitAttachments([
			uploaded({ id: "1", kind: "image", path: "/host/shot.png", dataUrl: "data:image/png;base64,AAA" }),
			uploaded({ id: "2", kind: "file", path: "/host/report.pdf" }),
		])
		expect(split).toEqual({ images: ["data:image/png;base64,AAA"], files: ["/host/report.pdf"] })
	})

	test("an image too large to inline falls back to a path", () => {
		const split = splitAttachments([uploaded({ kind: "image", path: "/host/big.png" })])
		expect(split).toEqual({ images: [], files: ["/host/big.png"] })
	})
})

describe("formatFileSize", () => {
	test("scales bytes, KB and MB", () => {
		expect(formatFileSize(512)).toBe("512 B")
		expect(formatFileSize(2048)).toBe("2 KB")
		expect(formatFileSize(3.4 * 1024 * 1024)).toBe("3.4 MB")
	})
})
