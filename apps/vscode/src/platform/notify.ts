/**
 * Push notifications for platform clients (P2b, ADR-0039).
 *
 * A paired phone is notified by the extension's own bridge: the host holds a
 * VAPID keypair and posts to the browser's push service itself. A platform
 * client is not on that path — the platform holds the keypair and the
 * subscriptions, and it is the one that stays reachable. So the extension's
 * notifier (debounced, gated on the conversation's sharing switch and the
 * user's settings, silent while a device is on screen) hands the notification
 * to the platform down the tunnel, and the platform fans it out.
 *
 * The seam is a module-level hook: `platform/index.ts` sets the sender (the
 * tunnel), `remote/index.ts` calls it. Neither imports the other.
 */

export interface PlatformNotifyEvent {
	/** `completed` or `needs_input` (the remote notifier's kinds). */
	kind: string
	title: string
	body: string
	/** Collapses repeats of the same task on the lock screen. */
	tag?: string
	/** The conversation the notification is about (its task id). */
	chatRef?: string
}

type PlatformNotifySender = (event: PlatformNotifyEvent) => boolean

let sender: PlatformNotifySender | undefined

/** Registers the tunnel as the way platform notifications leave this window (undefined clears it). */
export function setPlatformNotify(next: PlatformNotifySender | undefined): void {
	sender = next
}

/**
 * Hands one notification to the platform. Returns false when no platform
 * tunnel is registered or it is offline (the notification is then simply not
 * sent to platform clients; paired phones still get it from the bridge).
 */
export function sendPlatformNotify(event: PlatformNotifyEvent): boolean {
	return sender?.(event) ?? false
}
