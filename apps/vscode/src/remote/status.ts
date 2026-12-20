import type { RemoteControlState } from "@/shared/ExtensionMessage"

/**
 * Last known status of the opt-in remote-control bridge, published in
 * `ExtensionState.remoteControl` so the chat webview's Remote Control chip can
 * show whether the bridge is armed and how many devices are attached.
 *
 * Kept in a tiny module of its own (no imports beyond the type) so
 * `getStateToPostToWebview` can read it without pulling in the bridge, its TLS
 * server or the controller.
 */
let current: RemoteControlState = { armed: false, port: 0, connectedDevices: 0 }

/** Snapshot for `ExtensionState.remoteControl`. */
export function getRemoteControlStatus(): RemoteControlState {
	return current
}

/** Called by the remote-control module whenever the bridge status changes. */
export function setRemoteControlStatus(next: RemoteControlState): void {
	current = next
}
