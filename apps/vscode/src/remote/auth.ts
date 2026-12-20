import crypto from "node:crypto"
import type { SecretStorage } from "vscode"

const DEVICES_SECRET_KEY = "clemlab.remote.devices"
/**
 * How long a pairing code stays valid. Long enough to scan a QR code, unlock the
 * phone, open the page and type a passcode; short enough that a code read over
 * someone's shoulder is useless by the time they get to a browser.
 */
export const PAIRING_TTL_MS = 5 * 60 * 1000
const PAIRING_MAX_FAILED_ATTEMPTS = 5
const DEVICE_TOKEN_BYTES = 32

/** A device that completed pairing. The token itself is never persisted — only its SHA-256. */
export interface PairedDevice {
	id: string
	name: string
	tokenHash: string
	createdAt: string
	lastSeenAt?: string
}

export type PublicPairedDevice = Omit<PairedDevice, "tokenHash">

function hashToken(token: string): string {
	return crypto.createHash("sha256").update(token, "utf8").digest("hex")
}

function timingSafeEqualStrings(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8")
	const bufB = Buffer.from(b, "utf8")
	if (bufA.length !== bufB.length) {
		return false
	}
	return crypto.timingSafeEqual(bufA, bufB)
}

function isPairedDevice(value: unknown): value is PairedDevice {
	if (typeof value !== "object" || value === null) {
		return false
	}
	const candidate = value as Partial<PairedDevice>
	return typeof candidate.id === "string" && typeof candidate.name === "string" && typeof candidate.tokenHash === "string"
}

/**
 * Device tokens live in VS Code's SecretStorage (OS keychain backed), keyed by
 * device id, so a workspace-level settings sync never carries them.
 */
export class DeviceStore {
	constructor(private readonly secrets: SecretStorage) {}

	private async read(): Promise<PairedDevice[]> {
		const raw = await this.secrets.get(DEVICES_SECRET_KEY)
		if (!raw) {
			return []
		}
		try {
			const parsed: unknown = JSON.parse(raw)
			return Array.isArray(parsed) ? parsed.filter(isPairedDevice) : []
		} catch {
			return []
		}
	}

	private async write(devices: PairedDevice[]): Promise<void> {
		await this.secrets.store(DEVICES_SECRET_KEY, JSON.stringify(devices))
	}

	async list(): Promise<PublicPairedDevice[]> {
		const devices = await this.read()
		return devices.map(({ tokenHash: _tokenHash, ...rest }) => rest)
	}

	async add(name: string): Promise<{ device: PublicPairedDevice; token: string }> {
		const token = crypto.randomBytes(DEVICE_TOKEN_BYTES).toString("base64url")
		const device: PairedDevice = {
			id: crypto.randomUUID(),
			name: name.trim() || "Unnamed device",
			tokenHash: hashToken(token),
			createdAt: new Date().toISOString(),
		}
		const devices = await this.read()
		devices.push(device)
		await this.write(devices)
		const { tokenHash: _tokenHash, ...publicDevice } = device
		return { device: publicDevice, token }
	}

	async verify(token: string): Promise<PairedDevice | undefined> {
		if (!token) {
			return undefined
		}
		const hash = hashToken(token)
		const devices = await this.read()
		return devices.find((device) => timingSafeEqualStrings(device.tokenHash, hash))
	}

	async touch(id: string): Promise<void> {
		const devices = await this.read()
		const device = devices.find((d) => d.id === id)
		if (!device) {
			return
		}
		device.lastSeenAt = new Date().toISOString()
		await this.write(devices)
	}

	async revoke(id: string): Promise<boolean> {
		const devices = await this.read()
		const next = devices.filter((d) => d.id !== id)
		if (next.length === devices.length) {
			return false
		}
		await this.write(next)
		return true
	}
}

/**
 * Single-use, short-lived pairing codes. A code is consumed on first successful
 * redeem, expires after five minutes (`PAIRING_TTL_MS`), and is invalidated after
 * five wrong guesses.
 */
export class PairingManager {
	private code: string | null = null
	private expiresAt = 0
	private failedAttempts = 0

	constructor(private readonly devices: DeviceStore) {}

	start(): { code: string; expiresAt: number } {
		this.code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0")
		this.expiresAt = Date.now() + PAIRING_TTL_MS
		this.failedAttempts = 0
		return { code: this.code, expiresAt: this.expiresAt }
	}

	cancel(): void {
		this.code = null
		this.expiresAt = 0
		this.failedAttempts = 0
	}

	isActive(): boolean {
		return this.code !== null && Date.now() < this.expiresAt
	}

	async redeem(code: string, deviceName?: string): Promise<{ device: PublicPairedDevice; token: string } | null> {
		if (!this.code || Date.now() >= this.expiresAt) {
			this.cancel()
			return null
		}
		if (!timingSafeEqualStrings(code, this.code)) {
			this.failedAttempts += 1
			if (this.failedAttempts >= PAIRING_MAX_FAILED_ATTEMPTS) {
				this.cancel()
			}
			return null
		}
		// Single use: consume the code before creating the device.
		this.cancel()
		return this.devices.add(deviceName ?? "Remote device")
	}
}
