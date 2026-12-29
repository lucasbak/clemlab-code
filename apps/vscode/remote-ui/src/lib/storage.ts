/** Persists the paired device token in localStorage (per browser, per origin). */

const STORAGE_KEY = "clemlab.remote.session"

export interface StoredSession {
	baseUrl: string
	token: string
	deviceId: string
	deviceName: string
}

function storage(): Storage | null {
	try {
		return (globalThis as any).localStorage ?? null
	} catch {
		return null
	}
}

export function loadSession(): StoredSession | null {
	const raw = storage()?.getItem(STORAGE_KEY)
	if (!raw) {
		return null
	}
	try {
		const parsed = JSON.parse(raw)
		if (parsed && typeof parsed.baseUrl === "string" && typeof parsed.token === "string" && parsed.token.length > 0) {
			return {
				baseUrl: parsed.baseUrl,
				token: parsed.token,
				deviceId: typeof parsed.deviceId === "string" ? parsed.deviceId : "",
				deviceName: typeof parsed.deviceName === "string" ? parsed.deviceName : "Remote device",
			}
		}
	} catch {
		// fall through to clearing the corrupt entry
	}
	clearSession()
	return null
}

export function saveSession(session: StoredSession): void {
	storage()?.setItem(STORAGE_KEY, JSON.stringify(session))
}

export function clearSession(): void {
	storage()?.removeItem(STORAGE_KEY)
}

/**
 * The conversation this device was last looking at.
 *
 * Each paired device has its own view on the host (see src/remote/view.ts), so
 * a device keeps its own conversation: this is what it re-selects after a
 * reconnect or a page reload, instead of falling back to whatever the host
 * happens to have focused.
 */
const SELECTED_KEY = "clemlab.remote.conversation"

export function loadSelectedConversation(): string | null {
	const value = storage()?.getItem(SELECTED_KEY)
	return value && value.length > 0 ? value : null
}

export function saveSelectedConversation(taskId: string): void {
	storage()?.setItem(SELECTED_KEY, taskId)
}

export function clearSelectedConversation(): void {
	storage()?.removeItem(SELECTED_KEY)
}
