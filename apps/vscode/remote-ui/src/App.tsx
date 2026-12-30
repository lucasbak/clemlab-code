import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { MachinePicker } from "./components/MachinePicker"
import { PairScreen } from "./components/PairScreen"
import { TaskPanel } from "./components/TaskPanel"
import {
	clearChosenMachine,
	loadChosenMachine,
	loadPlatformConfig,
	type PlatformConfig,
	type PlatformMachine,
	platformClientId,
	platformClientName,
	relayUrl,
	saveChosenMachine,
} from "./lib/platform"
import { RemoteClient, UnauthorizedError, type WelcomeInfo } from "./lib/remote-client"
import { clearSession, loadSession, type StoredSession, saveSession } from "./lib/storage"

type Phase = "booting" | "pairing" | "picking" | "connecting" | "connected" | "reconnecting"

const MAX_RETRY_DELAY_MS = 30_000

/** Exponential backoff: 1s, 2s, 4s, … capped at 30s. */
function retryDelay(attempt: number): number {
	return Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** attempt)
}

/**
 * Server the pairing screen offers by default.
 *
 * When the bundle is served over HTTPS — either by the bridge itself on 8899 or
 * by a reverse proxy in front of it on 443 — the page's own origin is the
 * bridge as far as the browser is concerned, so pair against it (no hard-coded
 * port, no mixed content). Only a non-HTTPS origin (vite dev server, the Tauri
 * shell's `tauri://` bundle) falls back to the known host.
 */
function defaultBaseUrl(): string {
	const { protocol, origin } = window.location
	if (protocol === "https:") {
		return origin
	}
	return "https://builder22.clemlab.internal:8899"
}

export function App() {
	const [phase, setPhase] = useState<Phase>("booting")
	const [session, setSession] = useState<StoredSession | null>(null)
	const [platform, setPlatform] = useState<PlatformConfig | null>(null)
	const [machine, setMachine] = useState<PlatformMachine | null>(null)
	const [wanted, setWanted] = useState<string | null>(null)
	const [client, setClient] = useState<RemoteClient | null>(null)
	const [welcome, setWelcome] = useState<WelcomeInfo | null>(null)
	const [error, setError] = useState<string | null>(null)
	const [generation, setGeneration] = useState(0)
	const phaseRef = useRef<Phase>("booting")
	const retryNowRef = useRef<() => void>(() => {})
	const clientRef = useRef<RemoteClient | null>(null)
	phaseRef.current = phase
	clientRef.current = client

	// Where to connect. Local mode: the paired device token (extension listener). Platform
	// mode (ADR-0037): the relay of the chosen machine, on this page's own origin — the
	// browser's platform session is the credential and the page holds no token at all.
	const target = useMemo(() => {
		if (platform && machine) {
			const clientId = platformClientId()
			return {
				baseUrl: window.location.origin,
				token: "",
				relay: relayUrl(platform, machine.machine_id, clientId, platformClientName()),
			}
		}
		if (session) {
			return { baseUrl: session.baseUrl, token: session.token, relay: null }
		}
		return null
	}, [platform, machine, session])

	// Restore the paired session once, or read the platform's config.json (absent: the extension's own UI).
	useEffect(() => {
		let cancelled = false
		void (async () => {
			const config = await loadPlatformConfig()
			if (cancelled) {
				return
			}
			if (config) {
				setPlatform(config)
				// A machine named in the address bar (the dashboard's "Open" link) or the one last driven here.
				setWanted(new URLSearchParams(window.location.search).get("machine_id") ?? loadChosenMachine())
				setPhase("picking")
				return
			}
			const stored = loadSession()
			if (stored) {
				setSession(stored)
			} else {
				setPhase("pairing")
			}
		})()
		return () => {
			cancelled = true
		}
	}, [])

	/** Drops the device token (local) or the chosen machine (platform) and returns to the first screen. */
	const forget = useCallback(
		(message: string | null) => {
			if (platform) {
				clearChosenMachine()
				setMachine(null)
				setClient(null)
				setWelcome(null)
				setError(message)
				setPhase("picking")
				return
			}
			clearSession()
			setSession(null)
			setClient(null)
			setWelcome(null)
			setError(message)
			setPhase("pairing")
		},
		[platform],
	)

	// Connection lifecycle: one effect per (target, generation). The device token
	// survives transient drops — the client retries with exponential backoff and
	// only returns to pairing (or the machine picker) when the bridge explicitly
	// rejects it (4401 / 4403 close or an unauthorized handshake).
	useEffect(() => {
		if (!target) {
			return
		}
		let cancelled = false
		let attempt = 0
		let connectedOnce = false
		let timer: ReturnType<typeof setTimeout> | undefined
		let active: RemoteClient | null = null

		const retryLater = (reason: string) => {
			if (cancelled) {
				return
			}
			const delay = retryDelay(attempt)
			attempt += 1
			setPhase("reconnecting")
			setError(reason)
			timer = setTimeout(() => {
				timer = undefined
				void start()
			}, delay)
		}

		const start = async () => {
			if (cancelled) {
				return
			}
			if (!connectedOnce) {
				setPhase("connecting")
			}
			const next = target.relay
				? new RemoteClient(
						target.baseUrl,
						"",
						(globalThis as any).WebSocket,
						{},
						{
							url: target.relay,
							preauthenticated: true,
						},
					)
				: new RemoteClient(target.baseUrl, target.token)
			active = next
			next.onClose = ({ code, reason }) => {
				if (cancelled || active !== next) {
					return
				}
				active = null
				if (code === 4401 || code === 4403) {
					forget(reason || (target.relay ? "The platform refused the relay." : "This device was revoked. Pair again."))
					return
				}
				retryLater(reason || `Connection closed (${code})`)
			}
			next.onError = (err) => {
				if (!cancelled) {
					setError(err.message)
				}
			}
			try {
				const info = await next.connect()
				if (cancelled) {
					next.close()
					return
				}
				connectedOnce = true
				attempt = 0
				if (!target.relay && session) {
					saveSession(session)
				}
				setWelcome(info)
				setClient(next)
				setError(null)
				setPhase("connected")
			} catch (err) {
				if (cancelled) {
					return
				}
				active = null
				next.close()
				if (err instanceof UnauthorizedError) {
					forget(
						target.relay
							? "The platform refused the relay. Sign in again or pick another machine."
							: "Pairing expired or this device was revoked. Pair again.",
					)
					return
				}
				retryLater(err instanceof Error ? err.message : String(err))
			}
		}

		retryNowRef.current = () => {
			if (timer) {
				clearTimeout(timer)
				timer = undefined
			}
			// Drop whatever is still around first: a socket Safari froze without
			// closing would otherwise keep the app's dead subscriptions alive and
			// never be replaced. `close()` marks the client as closed by us, so it
			// does not report a close of its own and schedule a second attempt.
			active?.close()
			active = null
			void start()
		}
		void start()

		return () => {
			cancelled = true
			if (timer) {
				clearTimeout(timer)
			}
			retryNowRef.current = () => {}
			active?.close()
		}
	}, [target, generation, forget, session])

	// Coming back to the tab (iOS suspends sockets) or regaining network retries
	// immediately instead of waiting out the backoff.
	useEffect(() => {
		const maybeRetry = () => {
			if (phaseRef.current === "reconnecting") {
				retryNowRef.current()
				return
			}
			if (phaseRef.current !== "connected") {
				return
			}
			// Safari hands a suspended tab back with the socket already dead and no
			// close event ever delivered. Its timers were frozen with the tab, so
			// nothing inside the client notices; the app would sit on a dead
			// connection with the transcript frozen and no reconnect in sight.
			const current = clientRef.current
			if (current && !current.isOpen()) {
				retryNowRef.current()
			}
		}
		const onVisibility = () => {
			if (document.visibilityState === "visible") {
				maybeRetry()
			}
		}
		document.addEventListener("visibilitychange", onVisibility)
		window.addEventListener("online", maybeRetry)
		// Restored from the back/forward cache: the page comes back with every
		// timer and socket it had when Safari froze it.
		window.addEventListener("pageshow", maybeRetry)
		return () => {
			document.removeEventListener("visibilitychange", onVisibility)
			window.removeEventListener("online", maybeRetry)
			window.removeEventListener("pageshow", maybeRetry)
		}
	}, [])

	if (phase === "booting") {
		return (
			<div className="screen center">
				<div className="spinner" />
			</div>
		)
	}

	// Platform mode (ADR-0037): no pairing — a machine is picked, and the platform relays the session to it.
	if (platform) {
		if (!machine) {
			return (
				<MachinePicker
					config={platform}
					error={error}
					initial={wanted}
					onPick={(picked) => {
						saveChosenMachine(picked.machine_id)
						setWanted(null)
						setError(null)
						setGeneration((value) => value + 1)
						setMachine(picked)
					}}
				/>
			)
		}
		if (!client || !welcome) {
			const where = machine.machine_label || machine.machine_id.slice(0, 8)
			return (
				<div className="screen center">
					<div className="spinner" />
					<p className="muted">{phase === "reconnecting" ? `Reconnecting to ${where}…` : `Connecting to ${where}…`}</p>
					{error ? <p className="error small">{error}</p> : null}
				</div>
			)
		}
		return (
			<TaskPanel
				baseUrl={target?.baseUrl ?? window.location.origin}
				client={client}
				connection={phase === "connected" ? "online" : "reconnecting"}
				machineId={machine?.machine_id}
				onDisconnect={() => forget(null)}
				platform
				pushBase={platform?.push}
				token=""
				welcome={welcome}
			/>
		)
	}

	if (!session || phase === "pairing") {
		return (
			<PairScreen
				defaultBaseUrl={session?.baseUrl ?? defaultBaseUrl()}
				error={error}
				onPaired={(next) => {
					saveSession(next)
					setError(null)
					setGeneration((value) => value + 1)
					setSession(next)
				}}
			/>
		)
	}

	if (!client || !welcome) {
		return (
			<div className="screen center">
				<div className="spinner" />
				<p className="muted">
					{phase === "reconnecting"
						? `Reconnecting to ${session.baseUrl.replace(/^https?:\/\//, "")}…`
						: `Connecting to ${session.baseUrl.replace(/^https?:\/\//, "")}…`}
				</p>
				{error ? <p className="error small">{error}</p> : null}
			</div>
		)
	}

	return (
		<TaskPanel
			baseUrl={session.baseUrl}
			client={client}
			connection={phase === "connected" ? "online" : "reconnecting"}
			onDisconnect={() => forget(null)}
			token={session.token}
			welcome={welcome}
		/>
	)
}
