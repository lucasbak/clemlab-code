import crypto from "node:crypto"
import qrcode from "qrcode-generator"
import * as vscode from "vscode"
import { Logger } from "@/shared/services/Logger"
import type { PairingManager } from "./auth"

/** Webview view type; stable so a re-run of the command reuses the open panel. */
const VIEW_TYPE = "clemlab-code.remote.pair"

export interface PairPanelOptions {
	/** Address the phone should open, already resolved from `clemlab-code.remote.publicUrl`. */
	publicUrl: string
	/** Host name shown in the panel copy. */
	deviceName: string
	/** True when `publicUrl` was derived rather than configured, so it may not be reachable. */
	publicUrlGuessed: boolean
}

export interface PairPanelDeps {
	pairing: PairingManager
	/** Runs after every code is issued (audit log + clipboard). */
	onCodeIssued: (issued: { code: string; expiresAt: number }) => void | Promise<void>
}

/**
 * The URL the QR code encodes: the pairing code rides in the URL fragment so the
 * browser never sends it to the server — it stays out of Caddy's and the bridge's
 * access logs. The pairing page reads the fragment and clears it from the address
 * bar before submitting.
 */
export function pairUrl(publicUrl: string, code: string): string {
	return `${publicUrl.replace(/#.*$/, "")}#pair=${code}`
}

/** Inline SVG QR for `text`. Carries its own white background so it scans in dark themes. */
export function qrSvg(text: string): string {
	const qr = qrcode(0, "M")
	qr.addData(text)
	qr.make()
	return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true })
}

function escapeHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")
}

/** "m:ss" for the countdown, clamped at zero. */
export function formatClock(seconds: number): string {
	const safe = Math.max(0, Math.floor(seconds))
	return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`
}

export interface PairPanelHtmlOptions {
	/** Address shown in the panel (the QR payload adds `#pair=<code>`). */
	url: string
	code: string
	svg: string
	/** Epoch ms when the code stops working. */
	expiresAt: number
	deviceName: string
	publicUrlGuessed: boolean
	nonce: string
}

/** The panel's HTML for one issued code. Pure, so its shape can be unit-tested. */
export function pairPanelHtml(options: PairPanelHtmlOptions): string {
	const remaining = Math.max(0, Math.round((options.expiresAt - Date.now()) / 1000))
	const guessNote = options.publicUrlGuessed
		? `<p class="note">This address was derived from the bridge port. If your phone cannot open it, set <code>clemlab-code.remote.publicUrl</code> in VS Code settings to the address your phone can reach.</p>`
		: ""
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${options.nonce}'; script-src 'nonce-${options.nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair a device</title>
<style nonce="${options.nonce}">
	:root { color-scheme: light dark; }
	body {
		margin: 0;
		padding: 24px;
		font: 13px / 1.5 var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
		color: var(--vscode-foreground);
		background: var(--vscode-editor-background);
	}
	main { max-width: 420px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
	h1 { margin: 0; font-size: 18px; font-weight: 600; }
	.sub { margin: 0; color: var(--vscode-descriptionForeground); }
	.qr { align-self: center; background: #fff; border-radius: 12px; padding: 12px; }
	.qr svg { display: block; width: 232px; height: 232px; }
	.row { display: flex; align-items: center; gap: 8px; }
	.url {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--vscode-editor-font-family, monospace);
		font-size: 12px;
		background: var(--vscode-textCodeBlock-background);
		border-radius: 6px;
		padding: 8px 10px;
	}
	.code {
		flex: 1;
		font-family: var(--vscode-editor-font-family, monospace);
		font-size: 26px;
		letter-spacing: 0.3em;
		text-align: center;
		background: var(--vscode-textCodeBlock-background);
		border-radius: 6px;
		padding: 8px 10px 8px 18px;
	}
	button {
		border: 1px solid var(--vscode-button-border, transparent);
		border-radius: 6px;
		background: var(--vscode-button-secondaryBackground, transparent);
		color: var(--vscode-button-secondaryForeground, inherit);
		padding: 6px 12px;
		font: inherit;
		cursor: pointer;
	}
	button:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.2)); }
	button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
	button.primary:hover { background: var(--vscode-button-hoverBackground); }
	.status { margin: 0; color: var(--vscode-descriptionForeground); }
	.expired .status { color: var(--vscode-errorForeground); }
	.expired .code { opacity: 0.45; }
	.note { margin: 0; font-size: 12px; color: var(--vscode-editorWarning-foreground, var(--vscode-descriptionForeground)); }
	.actions { display: flex; gap: 8px; }
	code { font-family: var(--vscode-editor-font-family, monospace); }
</style>
</head>
<body>
<main>
	<h1>Pair a device</h1>
	<p class="sub">Scan this code with your phone's camera to open Clemlab Code on <strong>${escapeHtml(options.deviceName)}</strong>, or open the link and type the pairing code.</p>
	<div class="qr">${options.svg}</div>
	<div class="row">
		<code class="url" id="url">${escapeHtml(options.url)}</code>
		<button id="copy-url" type="button">Copy link</button>
	</div>
	<div class="row">
		<span class="code" id="code">${escapeHtml(options.code)}</span>
		<button id="copy-code" type="button">Copy code</button>
	</div>
	<p class="status"><span id="countdown">Expires in ${formatClock(remaining)}</span> · single use</p>
	${guessNote}
	<div class="actions">
		<button class="primary" id="new-code" type="button">New code</button>
		<button id="close" type="button">Close</button>
	</div>
</main>
<script nonce="${options.nonce}">
	const vscode = acquireVsCodeApi();
	const expiresAt = ${options.expiresAt};
	const countdown = document.getElementById('countdown');
	function tick() {
		const left = Math.round((expiresAt - Date.now()) / 1000);
		if (left <= 0) {
			countdown.textContent = 'Code expired';
			document.body.classList.add('expired');
			return;
		}
		const minutes = Math.floor(left / 60);
		const seconds = String(left % 60).padStart(2, '0');
		countdown.textContent = 'Expires in ' + minutes + ':' + seconds;
		setTimeout(tick, 250);
	}
	tick();
	function copy(text, button) {
		vscode.postMessage({ type: 'copy', text: text });
		const label = button.textContent;
		button.textContent = 'Copied';
		setTimeout(function () { button.textContent = label; }, 1200);
	}
	document.getElementById('copy-url').addEventListener('click', function () {
		copy(document.getElementById('url').textContent, this);
	});
	document.getElementById('copy-code').addEventListener('click', function () {
		copy(document.getElementById('code').textContent, this);
	});
	document.getElementById('new-code').addEventListener('click', function () {
		vscode.postMessage({ type: 'newCode' });
	});
	document.getElementById('close').addEventListener('click', function () {
		vscode.postMessage({ type: 'close' });
	});
</script>
</body>
</html>`
}

/**
 * The "Pair a device" panel: shows a QR code for `<publicUrl>#pair=<code>`, the
 * URL and the 6-digit code, with a live countdown and a "New code" button.
 *
 * One panel per window: re-running the command reuses the open panel and issues a
 * fresh code (which invalidates the previous one). Closing the panel withdraws
 * the code, so nothing can be redeemed after it is gone.
 */
export class PairPanel {
	private static current: PairPanel | undefined
	private readonly disposables: vscode.Disposable[] = []
	private options: PairPanelOptions

	private constructor(
		private readonly panel: vscode.WebviewPanel,
		private readonly deps: PairPanelDeps,
		options: PairPanelOptions,
	) {
		this.options = options
		this.panel.onDidDispose(() => this.dispose(), null, this.disposables)
		this.panel.webview.onDidReceiveMessage((message) => void this.handleMessage(message), null, this.disposables)
		this.issueCode()
	}

	/** Opens the panel, or reuses the open one, and issues a fresh single-use code. */
	static show(deps: PairPanelDeps, options: PairPanelOptions): PairPanel {
		if (PairPanel.current) {
			PairPanel.current.options = options
			PairPanel.current.panel.reveal(vscode.ViewColumn.Beside, true)
			PairPanel.current.issueCode()
			return PairPanel.current
		}
		const panel = vscode.window.createWebviewPanel(VIEW_TYPE, "Pair a device", vscode.ViewColumn.Beside, {
			enableScripts: true,
			retainContextWhenHidden: false,
		})
		const instance = new PairPanel(panel, deps, options)
		PairPanel.current = instance
		return instance
	}

	/** Issues a code and (re)renders the panel around it. */
	private issueCode(): void {
		const { code, expiresAt } = this.deps.pairing.start()
		const url = pairUrl(this.options.publicUrl, code)
		this.panel.webview.html = pairPanelHtml({
			url: this.options.publicUrl,
			code,
			svg: qrSvg(url),
			expiresAt,
			deviceName: this.options.deviceName,
			publicUrlGuessed: this.options.publicUrlGuessed,
			nonce: crypto.randomBytes(16).toString("base64"),
		})
		void Promise.resolve(this.deps.onCodeIssued({ code, expiresAt })).catch((error) => {
			Logger.error(`[Remote] Failed to record the pairing code: ${error instanceof Error ? error.message : String(error)}`)
		})
	}

	private async handleMessage(message: unknown): Promise<void> {
		const payload = (message ?? {}) as { type?: unknown; text?: unknown }
		if (payload.type === "copy" && typeof payload.text === "string") {
			await vscode.env.clipboard.writeText(payload.text)
			return
		}
		if (payload.type === "newCode") {
			this.issueCode()
			return
		}
		if (payload.type === "close") {
			this.panel.dispose()
		}
	}

	private dispose(): void {
		if (PairPanel.current === this) {
			PairPanel.current = undefined
		}
		// Closing the panel withdraws the code: nothing can be redeemed afterwards.
		this.deps.pairing.cancel()
		for (const disposable of this.disposables) {
			disposable.dispose()
		}
	}
}
