/**
 * The seam between the per-conversation remote-control switches (owned by
 * `SdkController` / `TaskService.setTaskRemoteControl`) and the remote bridge
 * (`src/remote/index.ts`).
 *
 * Kept in a tiny module with no imports so the controller can ask for the
 * bridge to arm — or to let go — without pulling in the bridge, its TLS server
 * or VS Code. When no bridge is registered (tests, or a host that never called
 * `registerRemoteControl`) arming fails cleanly instead of throwing.
 */
export interface RemoteControlExposure {
	/**
	 * Arms the bridge when it is not listening yet. Resolves whether it is
	 * listening afterwards, with the reason when it is not.
	 */
	ensureArmed(): Promise<{ armed: boolean; error?: string }>
	/**
	 * Disarms the bridge when only the conversation switches had armed it. A
	 * bridge the user armed explicitly (command, or a previous window) stays up.
	 */
	releaseWhenUnused(): Promise<void>
}

let exposure: RemoteControlExposure | undefined

/** Called by the remote module once the bridge exists. */
export function setRemoteControlExposure(next: RemoteControlExposure | undefined): void {
	exposure = next
}

/** Arms the bridge for a conversation whose remote-control switch was just turned on. */
export async function ensureRemoteControlArmed(): Promise<{ armed: boolean; error?: string }> {
	if (!exposure) {
		return { armed: false, error: "Remote control is not available in this window." }
	}
	return exposure.ensureArmed()
}

/** Releases a bridge that only the conversation switches had armed. */
export async function releaseRemoteControlArm(): Promise<void> {
	await exposure?.releaseWhenUnused()
}
