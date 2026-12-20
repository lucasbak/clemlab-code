import { type FormEvent, useCallback, useEffect, useState } from "react"
import { PairingError, pairDevice, parsePairHash } from "../lib/pairing"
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

	const submitPair = useCallback(
		async (rawCode: string, rawBaseUrl: string) => {
			const normalized = normalizeBaseUrl(rawBaseUrl)
			if (!normalized) {
				setLocalError("Enter the bridge URL, e.g. https://builder22.clemlab.internal:8899")
				return
			}
			if (!/^\d{6}$/.test(rawCode.trim())) {
				setLocalError("The pairing code is 6 digits.")
				return
			}
			setBusy(true)
			setLocalError(null)
			try {
				const result = await pairDevice(normalized, rawCode, deviceName)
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
		},
		[deviceName, onPaired],
	)

	// A pairing QR encodes `<publicUrl>#pair=<code>`. Read the code from the
	// fragment, drop it from the address bar (so a reload or a copied link never
	// carries a spent code) and submit once — the user only has to confirm.
	useEffect(() => {
		const fromHash = parsePairHash(window.location.hash)
		if (!fromHash) {
			return
		}
		window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
		setCode(fromHash)
		void submitPair(fromHash, defaultBaseUrl)
	}, [defaultBaseUrl, submitPair])

	async function submit(event: FormEvent) {
		event.preventDefault()
		await submitPair(code, baseUrl)
	}

	const message = localError ?? error

	return (
		<div className="screen">
			<form className="pair-card" onSubmit={submit}>
				<h1>Pair this device</h1>
				<p className="muted small" style={{ margin: 0 }}>
					Scan the QR code in VS Code, or run <strong>Clemlab Code: Remote: Pair a Device</strong> and type the 6-digit
					code it shows. Arriving from a QR link fills this in automatically.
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
