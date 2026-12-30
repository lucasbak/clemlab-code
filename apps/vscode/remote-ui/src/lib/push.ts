/**
 * Web Push wiring for the remote UI.
 *
 * The bridge sends notifications for "task finished" / "needs input" (see
 * src/remote/notifier.ts) through the standard Web Push protocol. This module
 * owns the browser half: registering the service worker (`/sw.js`), creating
 * the PushSubscription with the host's VAPID public key, reporting it to the
 * bridge, and turning it off again.
 *
 * iOS reality check: Safari only exposes PushManager in a Home Screen web app
 * (iOS 16.4+), so `pushSupport()` reports "needs-install" for a plain Safari tab
 * and the Environment panel tells the user to add the app to the Home Screen.
 */

export interface PushSubscriptionPayload {
	endpoint: string
	keys: { p256dh: string; auth: string }
}

export type PushSupport = "ready" | "needs-install" | "unsupported"

function hasPushApi(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof navigator !== "undefined" &&
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		"Notification" in window
	)
}

/** True when the page runs as an installed app (Home Screen / standalone display mode). */
export function isStandalone(): boolean {
	if (typeof window === "undefined") {
		return false
	}
	const nav = window.navigator as Navigator & { standalone?: boolean }
	const media = typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches
	return media || nav.standalone === true
}

export function isIos(): boolean {
	if (typeof navigator === "undefined") {
		return false
	}
	const ua = navigator.userAgent || ""
	// iPadOS 13+ reports a Mac UA; the touch points distinguish it from a real Mac.
	const iPadOs = /Macintosh/.test(ua) && typeof document !== "undefined" && "ontouchend" in document
	return /iPad|iPhone|iPod/.test(ua) || iPadOs
}

/** Whether Web Push can be enabled on this device, and if not, why. */
export function pushSupport(): PushSupport {
	if (!hasPushApi()) {
		return "unsupported"
	}
	if (isIos() && !isStandalone()) {
		return "needs-install"
	}
	return "ready"
}

/** Registers `sw.js` beside the app (idempotent) and resolves with the active registration. */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
		return null
	}
	try {
		// Relative to the app, not the origin: the same bundle is served at `/` by the
		// extension's bridge and at `/code/app/` by the platform (ADR-0037), and a service
		// worker may only claim its own directory.
		const registration = await navigator.serviceWorker.register("./sw.js", { scope: "./" })
		await navigator.serviceWorker.ready
		return registration
	} catch {
		return null
	}
}

/** VAPID public key (base64url) → the raw bytes `pushManager.subscribe` expects. */
export function urlBase64ToUint8Array(base64: string): Uint8Array {
	const padding = "=".repeat((4 - (base64.length % 4)) % 4)
	const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/")
	const raw = atob(normalized)
	const output = new Uint8Array(raw.length)
	for (let index = 0; index < raw.length; index++) {
		output[index] = raw.charCodeAt(index)
	}
	return output
}

function toPayload(subscription: PushSubscription): PushSubscriptionPayload | null {
	const json = subscription.toJSON ? subscription.toJSON() : undefined
	const endpoint = json?.endpoint ?? subscription.endpoint
	const p256dh = json?.keys?.p256dh
	const auth = json?.keys?.auth
	if (!endpoint || !p256dh || !auth) {
		return null
	}
	return { endpoint, keys: { p256dh, auth } }
}

/** The subscription this browser already holds, if any. */
export async function currentSubscription(): Promise<PushSubscriptionPayload | null> {
	const registration = await registerServiceWorker()
	if (!registration) {
		return null
	}
	const existing = await registration.pushManager.getSubscription()
	return existing ? toPayload(existing) : null
}

/**
 * Creates (or reuses) the PushSubscription for `vapidPublicKey`. Must be called
 * from a user gesture the first time: iOS/Chrome show the permission prompt then.
 */
export async function ensureSubscription(vapidPublicKey: string): Promise<PushSubscriptionPayload> {
	const registration = await registerServiceWorker()
	if (!registration) {
		throw new Error("Service worker unavailable — notifications need HTTPS.")
	}
	const existing = await registration.pushManager.getSubscription()
	if (existing) {
		const payload = toPayload(existing)
		if (payload) {
			return payload
		}
		await existing.unsubscribe().catch(() => undefined)
	}
	const subscription = await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) as BufferSource,
	})
	const payload = toPayload(subscription)
	if (!payload) {
		throw new Error("The browser returned an incomplete push subscription.")
	}
	return payload
}

async function postJson(url: string, token: string, body: unknown): Promise<void> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			// Platform mode (ADR-0039): the session cookie is the credential and the
			// dashboard adds the bearer, so the page sends none.
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		credentials: token ? "same-origin" : "include",
		body: JSON.stringify(body),
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`The host refused the subscription (${response.status})${detail ? `: ${detail}` : ""}`)
	}
}

/**
 * The VAPID public key to subscribe with. Local mode: the host's own key, from
 * the bridge's `welcome`. Platform mode (ADR-0039): the platform's key, read
 * from its push endpoint (`base` is the same prefix `reportSubscription` takes,
 * e.g. `/code/app/api`) with the session cookie the browser already holds.
 */
export async function loadPushKey(base: string): Promise<string> {
	const response = await fetch(`${base.replace(/\/+$/, "")}/push/key`, { cache: "no-store", credentials: "include" })
	if (!response.ok) {
		throw new Error(`The platform did not offer a notification key (${response.status}).`)
	}
	const body = await response.json()
	if (typeof body?.key !== "string" || !body.key) {
		throw new Error("The platform returned no notification key.")
	}
	return body.key
}

/** Reports a subscription so notifications can be pushed to this device (bridge, or platform in platform mode). */
export function reportSubscription(baseUrl: string, token: string, subscription: PushSubscriptionPayload): Promise<void> {
	return postJson(`${baseUrl.replace(/\/+$/, "")}/push/subscribe`, token, subscription)
}

/** Removes the subscription and unsubscribes the browser. */
export async function disablePush(baseUrl: string, token: string): Promise<void> {
	const registration = await registerServiceWorker()
	const existing = registration ? await registration.pushManager.getSubscription() : null
	if (!existing) {
		return
	}
	await postJson(`${baseUrl.replace(/\/+$/, "")}/push/unsubscribe`, token, { endpoint: existing.endpoint }).catch(
		() => undefined,
	)
	await existing.unsubscribe().catch(() => undefined)
}

/**
 * The app's channel (P2c, ADR-0041). A WKWebView has no Push API, so the macOS/iOS app
 * is notified by APNs: the shell registers for remote notifications, injects the device
 * token into the page as `window.__clemlabApns`, and this module reports it to the
 * platform through the same push prefix (the session cookie is the credential). The
 * notification itself is the shell's; the page only says which device belongs to whom.
 */
export interface ApnsDevice {
	token: string
	topic?: string
	environment?: "production" | "sandbox"
}

/** The token the app injected, if this page runs in the app and it has one yet. */
export function readApnsDevice(): ApnsDevice | null {
	const held = (globalThis as any).__clemlabApns
	if (!held || typeof held.token !== "string" || !/^[0-9a-f]{64,200}$/.test(held.token)) {
		return null
	}
	return {
		token: held.token,
		topic: typeof held.topic === "string" ? held.topic : undefined,
		environment: held.environment === "sandbox" ? "sandbox" : held.environment === "production" ? "production" : undefined,
	}
}

export interface ApnsReport {
	ok: boolean
	/** The platform's answer (0 when it could not be reached). */
	status: number
	detail: string
}

/**
 * Reports the app's device token for the signed-in human. A refusal is a report, not an
 * exception: the Environment panel says which one it was (503 = the platform has no APNs key).
 */
export async function registerApnsDevice(base: string, device: ApnsDevice): Promise<ApnsReport> {
	try {
		const response = await fetch(`${base.replace(/\/+$/, "")}/push/apns`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify(device),
		})
		return { ok: response.ok, status: response.status, detail: response.ok ? "" : await response.text().catch(() => "") }
	} catch {
		return { ok: false, status: 0, detail: "The platform could not be reached." }
	}
}

/** Forgets the app's device token (notifications turned off). Best-effort. */
export async function unregisterApnsDevice(base: string, token: string): Promise<void> {
	await fetch(`${base.replace(/\/+$/, "")}/push/apns/unregister`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ token }),
	}).catch(() => undefined)
}

/** Shows a local notification (proves the display path without a round trip to the host). */
export async function showTestNotification(): Promise<void> {
	const registration = await registerServiceWorker()
	if (!registration) {
		throw new Error("Service worker unavailable — notifications need HTTPS.")
	}
	const app = typeof document !== "undefined" ? document.baseURI : "/"
	await registration.showNotification("Clemlab Code", {
		body: "Notifications are working on this device.",
		icon: new URL("icon.png", app).href,
		tag: "clemlab-test",
		data: { url: app },
	})
}

/** Drives the installed-app icon badge (1 while the agent is waiting on the user). */
export function setAppBadge(count: number): void {
	const nav =
		typeof navigator !== "undefined"
			? (navigator as Navigator & {
					setAppBadge?: (count?: number) => Promise<void>
					clearAppBadge?: () => Promise<void>
				})
			: undefined
	try {
		if (count > 0) {
			void nav?.setAppBadge?.(count)?.catch?.(() => undefined)
		} else {
			void nav?.clearAppBadge?.()?.catch?.(() => undefined)
		}
	} catch {
		// Badging API is best-effort (not available on every browser).
	}
}
