import { useCallback, useEffect, useRef, useState } from "react"
import { PairScreen } from "./components/PairScreen"
import { TaskPanel } from "./components/TaskPanel"
import { RemoteClient, UnauthorizedError, type WelcomeInfo } from "./lib/remote-client"
import { clearSession, loadSession, type StoredSession, saveSession } from "./lib/storage"

type Phase = "booting" | "pairing" | "connecting" | "connected"

/** When the bundle is served by the bridge itself, pair against the same origin. */
function defaultBaseUrl(): string {
	const { protocol, port, origin } = window.location
	if (protocol === "https:" && port === "8899") {
		return origin
	}
	return "https://builder22.clemlab.internal:8899"
}

export function App() {
	const [phase, setPhase] = useState<Phase>("booting")
	const [client, setClient] = useState<RemoteClient | null>(null)
	const [welcome, setWelcome] = useState<WelcomeInfo | null>(null)
	const [session, setSession] = useState<StoredSession | null>(null)
	const [error, setError] = useState<string | null>(null)
	const clientRef = useRef<RemoteClient | null>(null)

	const forget = useCallback((message: string | null) => {
		clientRef.current?.close()
		clientRef.current = null
		clearSession()
		setClient(null)
		setWelcome(null)
		setSession(null)
		setError(message)
		setPhase("pairing")
	}, [])

	const connect = useCallback(async (next: StoredSession) => {
		setPhase("connecting")
		setError(null)
		const nextClient = new RemoteClient(next.baseUrl, next.token)
		clientRef.current = nextClient
		nextClient.onClose = ({ code, reason }) => {
			if (clientRef.current !== nextClient) {
				return
			}
			clientRef.current = null
			clearSession()
			setClient(null)
			setWelcome(null)
			setError(
				code === 4401
					? reason || "This device was revoked. Pair again."
					: "The bridge closed the connection. Re-arm it in VS Code, then pair again.",
			)
			setPhase("pairing")
		}
		try {
			const info = await nextClient.connect()
			setWelcome(info)
			setSession(next)
			setClient(nextClient)
			saveSession(next)
			setPhase("connected")
		} catch (err) {
			if (clientRef.current === nextClient) {
				clientRef.current = null
			}
			nextClient.close()
			clearSession()
			setError(
				err instanceof UnauthorizedError
					? "Pairing expired or this device was revoked. Pair again."
					: err instanceof Error
						? err.message
						: String(err),
			)
			setPhase("pairing")
		}
	}, [])

	useEffect(() => {
		const stored = loadSession()
		if (stored) {
			setSession(stored)
			void connect(stored)
		} else {
			setPhase("pairing")
		}
	}, [connect])

	if (phase === "booting" || phase === "connecting") {
		return (
			<div className="screen center">
				<div className="spinner" />
				<p className="muted">{phase === "booting" ? "Loading…" : `Connecting to ${session?.baseUrl ?? "the bridge"}…`}</p>
			</div>
		)
	}

	if (phase !== "connected" || !client || !welcome || !session) {
		return (
			<PairScreen
				defaultBaseUrl={session?.baseUrl ?? defaultBaseUrl()}
				error={error}
				onPaired={(next) => {
					saveSession(next)
					void connect(next)
				}}
			/>
		)
	}

	return (
		<div className="app">
			<header className="topbar">
				<div className="topbar-text">
					<div className="brand">Clemlab Code</div>
					<div className="muted small">
						{welcome.deviceName} · bridge {welcome.serverVersion} · {session.baseUrl.replace(/^https?:\/\//, "")}
					</div>
				</div>
				<button className="ghost" onClick={() => forget(null)} type="button">
					Disconnect
				</button>
			</header>
			<TaskPanel client={client} />
		</div>
	)
}
