import type { SecretStorage } from "vscode"
import { generateVAPIDKeys, sendNotification } from "web-push"
import { Logger } from "@/shared/services/Logger"
import type { DeviceStore, PushSubscriptionRecord } from "./auth"

const VAPID_SECRET_KEY = "clemlab.remote.vapid"
/** Contact address for the VAPID JWT `sub` claim (required by Apple/Google). */
const VAPID_SUBJECT = "mailto:remote@clemlab.internal"
/** How long the push service keeps an undelivered notification (seconds). */
const PUSH_TTL_SECONDS = 10 * 60

export interface VapidKeys {
	publicKey: string
	privateKey: string
}

/** What the service worker shows; `tag` collapses repeats for the same task. */
export interface PushPayload {
	title: string
	body: string
	tag?: string
	url?: string
}

export type PushSendResult = "sent" | "gone" | "failed"

/** The transport seam so tests can run without talking to Apple/Google. */
export interface PushSender {
	send(subscription: PushSubscriptionRecord, payload: PushPayload): Promise<PushSendResult>
}

/**
 * Loads the host's VAPID keypair from SecretStorage, generating it on first use.
 * The keypair is the identity the push services bind subscriptions to, so it
 * must survive restarts — regenerating it would invalidate every subscription.
 */
export async function loadOrCreateVapidKeys(secrets: SecretStorage): Promise<VapidKeys> {
	const stored = await secrets.get(VAPID_SECRET_KEY)
	if (stored) {
		try {
			const parsed = JSON.parse(stored) as Partial<VapidKeys>
			if (
				typeof parsed.publicKey === "string" &&
				parsed.publicKey &&
				typeof parsed.privateKey === "string" &&
				parsed.privateKey
			) {
				return { publicKey: parsed.publicKey, privateKey: parsed.privateKey }
			}
		} catch {
			// Corrupt entry: fall through and regenerate.
		}
	}
	const keys = generateVAPIDKeys()
	await secrets.store(VAPID_SECRET_KEY, JSON.stringify(keys))
	return keys
}

function statusCodeOf(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) {
		return undefined
	}
	const statusCode = (error as { statusCode?: unknown }).statusCode
	return typeof statusCode === "number" ? statusCode : undefined
}

/** Wraps `web-push`, mapping a 404/410 (subscription evicted) to `"gone"`. */
export function createWebPushSender(vapid: VapidKeys): PushSender {
	return {
		async send(subscription, payload) {
			try {
				await sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, JSON.stringify(payload), {
					vapidDetails: { subject: VAPID_SUBJECT, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
					TTL: PUSH_TTL_SECONDS,
					urgency: "high",
					timeout: 10_000,
				})
				return "sent"
			} catch (error) {
				const statusCode = statusCodeOf(error)
				if (statusCode === 404 || statusCode === 410) {
					return "gone"
				}
				const message = error instanceof Error ? error.message : String(error)
				Logger.warn(`[Remote] Push delivery failed${statusCode ? ` (${statusCode})` : ""}: ${message}`)
				return "failed"
			}
		},
	}
}

export interface PushServiceDeps {
	devices: DeviceStore
	secrets: SecretStorage
	/** Test seam; defaults to the real web-push transport. */
	sender?: PushSender
}

/**
 * Owns the VAPID keypair and the fan-out from one notification event to every
 * subscribed device. Subscriptions the push service reports as gone are pruned
 * so the device store does not accumulate dead endpoints.
 */
export class PushService {
	private vapid?: VapidKeys
	private sender?: PushSender

	constructor(private readonly deps: PushServiceDeps) {}

	private async keys(): Promise<VapidKeys> {
		if (!this.vapid) {
			this.vapid = await loadOrCreateVapidKeys(this.deps.secrets)
		}
		return this.vapid
	}

	/** VAPID public key the UI subscribes with; also sent in the `welcome` frame. */
	async publicKey(): Promise<string> {
		return (await this.keys()).publicKey
	}

	/** Sends `payload` to every registered subscription; resolves with the number delivered. */
	async sendToAll(payload: PushPayload): Promise<number> {
		const targets = await this.deps.devices.pushTargets()
		if (targets.length === 0) {
			return 0
		}
		if (!this.sender) {
			this.sender = this.deps.sender ?? createWebPushSender(await this.keys())
		}
		let delivered = 0
		await Promise.all(
			targets.map(async (target) => {
				const result = await this.sender?.send(target.subscription, payload)
				if (result === "sent") {
					delivered += 1
					return
				}
				if (result === "gone") {
					await this.deps.devices.removePushSubscriptionByEndpoint(target.subscription.endpoint)
				}
			}),
		)
		return delivered
	}
}
