import { describe, expect, it } from "bun:test"
import { formatClock, pairPanelHtml, pairUrl, qrSvg } from "../pair-panel"

describe("pairUrl", () => {
	it("puts the code in the fragment so it never reaches the server", () => {
		expect(pairUrl("https://builder22.clemlab.internal/chat", "042137")).toBe(
			"https://builder22.clemlab.internal/chat#pair=042137",
		)
		expect(pairUrl("https://host:8899/", "123456")).toBe("https://host:8899/#pair=123456")
	})

	it("replaces any existing fragment", () => {
		expect(pairUrl("https://host/chat#section", "123456")).toBe("https://host/chat#pair=123456")
	})
})

describe("qrSvg", () => {
	it("returns a self-contained svg with no script", () => {
		const svg = qrSvg(pairUrl("https://builder22.clemlab.internal/chat", "123456"))
		expect(svg.startsWith("<svg")).toBe(true)
		expect(svg).toContain("<path")
		expect(svg).not.toContain("<script")
		expect(svg.toLowerCase()).not.toContain("onload")
	})
})

describe("formatClock", () => {
	it("renders m:ss and clamps at zero", () => {
		expect(formatClock(299)).toBe("4:59")
		expect(formatClock(60)).toBe("1:00")
		expect(formatClock(5)).toBe("0:05")
		expect(formatClock(0)).toBe("0:00")
		expect(formatClock(-12)).toBe("0:00")
	})
})

describe("pairPanelHtml", () => {
	const base = {
		url: "https://builder22.clemlab.internal/chat",
		code: "042137",
		svg: "<svg></svg>",
		expiresAt: Date.now() + 5 * 60 * 1000,
		deviceName: "builder22",
		publicUrlGuessed: false,
		nonce: "n0nce",
	}

	it("renders the code, the link and a nonce-bound CSP", () => {
		const html = pairPanelHtml(base)
		expect(html).toContain("042137")
		expect(html).toContain("https://builder22.clemlab.internal/chat")
		expect(html).toContain("default-src 'none'")
		expect(html).toContain("script-src 'nonce-n0nce'")
		expect(html).toContain('style nonce="n0nce"')
		expect(html).toContain('<script nonce="n0nce">')
		// The displayed link is the bare URL; only the QR payload carries the code.
		expect(html).not.toContain("pair=042137")
		expect(html).toContain("New code")
		expect(html).toContain("Expires in ")
	})

	it("warns only when the public URL was guessed", () => {
		expect(pairPanelHtml(base)).not.toContain("clemlab-code.remote.publicUrl</code>")
		expect(pairPanelHtml({ ...base, publicUrlGuessed: true })).toContain("clemlab-code.remote.publicUrl</code>")
	})

	it("escapes the url and device name", () => {
		const html = pairPanelHtml({
			...base,
			url: "https://host/chat?a=1&b=<x>",
			deviceName: "<b>host</b>",
		})
		expect(html).toContain("https://host/chat?a=1&amp;b=&lt;x&gt;")
		expect(html).toContain("&lt;b&gt;host&lt;/b&gt;")
		expect(html).not.toContain("<b>host</b>")
	})
})
