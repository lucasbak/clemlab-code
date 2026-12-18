import { unwatchFile, watchFile } from "node:fs"

export interface CertWatcher {
	close(): void
}

/**
 * Polls the given PEM files and calls `onChange` (debounced) whenever any of
 * them changes on disk.
 *
 * Certificates issued by the internal ACME server are short-lived and rotated
 * by certbot, so the bridge reloads them in place (`https.Server.setSecureContext`)
 * instead of requiring the user to disarm and re-arm.
 */
export function watchCertificateFiles(
	paths: string[],
	onChange: () => void,
	options: { intervalMs?: number; debounceMs?: number } = {},
): CertWatcher {
	const intervalMs = options.intervalMs ?? 15_000
	const debounceMs = options.debounceMs ?? 500
	let timer: NodeJS.Timeout | undefined
	let closed = false

	const listener = () => {
		if (closed) {
			return
		}
		if (timer) {
			clearTimeout(timer)
		}
		timer = setTimeout(() => {
			timer = undefined
			if (!closed) {
				onChange()
			}
		}, debounceMs)
		timer.unref?.()
	}

	for (const filePath of paths) {
		watchFile(filePath, { interval: intervalMs }, listener)
	}

	return {
		close: () => {
			closed = true
			if (timer) {
				clearTimeout(timer)
				timer = undefined
			}
			for (const filePath of paths) {
				unwatchFile(filePath, listener)
			}
		},
	}
}
