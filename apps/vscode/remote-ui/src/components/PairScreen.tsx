import { type FormEvent, useState } from "react"
import { PairingError, pairDevice } from "../lib/pairing"
import type { StoredSession } from "../lib/storage"

interface PairScreenProps {
	defaultBaseUrl: string
	error: string | null
	onPaired: (session: StoredSession) => void
}

function normalizeBaseUrl(input: string): string {
	const trimmed = input.trim().replace(/\/+$/, "")
	if (!trimmed) {
		return ""
	}
	if (!/^https?:\/\//i.test(trimmed)) {
		return `https://${trimmed}`
	}
	return trimmed
}

function guessDeviceName(): string {
	const ua = navigator.userAgent
	if (/iPhone/i.test(ua)) {
		return "iPhone"
	}
	if (/iPad/i.test(ua)) {
		return "iPad"
	}
	if (/Android/i.test(ua)) {
		return "Android"
	}
	if (/Macintosh/i.test(ua)) {
		return "Mac"
	}
	if (/Windows/i.test(ua)) {
		return "Windows"
	}
	return "Remote device"
}

export function PairScreen({ defaultBaseUrl, error, onPaired }: PairScreenProps) {
	const [baseUrl, setBaseUrl] = useState(defaultBaseUrl)
	const [code, setCode] = useState("")
	const [deviceName, setDeviceName] = useState(guessDeviceName())
	const [busy, setBusy] = useState(false)
	const [localError, setLocalError] = useState<string | null>(null)

	async function submit(event: FormEvent) {
		event.preventDefault()
		const normalized = normalizeBaseUrl(baseUrl)
		if (!normalized) {
			setLocalError("Enter the bridge URL, e.g. https://builder22.clemlab.internal:8899")
			return
		}
		if (!/^\d{6}$/.test(code.trim())) {
			setLocalError("The pairing code is 6 digits.")
			return
		}
		setBusy(true)
		setLocalError(null)
		try {
			const result = await pairDevice(normalized, code, deviceName)
			onPaired({
				baseUrl: normalized,
				token: result.token,
				deviceId: result.deviceId,
				deviceName: result.deviceName || deviceName,
			})
		} catch (err) {
			setLocalError(err instanceof PairingError ? err.message : err instanceof Error ? err.message : String(err))
		} finally {
			setBusy(false)
		}
	}

	const message = localError ?? error

	return (
		<div className="screen">
			<form className="pair-card" onSubmit={submit}>
				<h1>Pair this device</h1>
				<p className="muted small" style={{ margin: 0 }}>
					In VS Code run <strong>Clemlab Code: Remote: Pair a Device</strong> and type the 6-digit code it copies to
					your clipboard.
				</p>

				<div className="field">
					<label htmlFor="base-url">Bridge URL</label>
					<input
						autoCapitalize="none"
						autoCorrect="off"
						id="base-url"
						onChange={(event) => setBaseUrl(event.target.value)}
						placeholder="https://builder22.clemlab.internal:8899"
						spellCheck={false}
						value={baseUrl}
					/>
				</div>

				<div className="field">
					<label htmlFor="code">Pairing code</label>
					<input
						autoComplete="one-time-code"
						id="code"
						inputMode="numeric"
						maxLength={6}
						onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
						placeholder="123456"
						style={{ letterSpacing: "0.35em", fontSize: 20, textAlign: "center" }}
						value={code}
					/>
				</div>

				<div className="field">
					<label htmlFor="device-name">Device name</label>
					<input id="device-name" onChange={(event) => setDeviceName(event.target.value)} value={deviceName} />
				</div>

				{message ? <div className="error">{message}</div> : null}

				<button className="primary" disabled={busy} type="submit">
					{busy ? "Pairing…" : "Pair"}
				</button>
			</form>
		</div>
	)
}
