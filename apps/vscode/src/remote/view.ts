/**
 * The view id a paired remote device's RPCs run under.
 *
 * The host keeps one conversation per view (`SdkController.runInView`): the
 * default view is the host's focused conversation (the sidebar), an editor-tab
 * panel is its own view, and so is each paired remote device. Giving a device
 * its own view is what lets it look at any conversation shared with it —
 * transcript, turn state, mode, queued prompts — without moving the host's
 * focus or another device's, and keeps the state it renders identical to the
 * host's record of that conversation.
 *
 * The bridge stamps this id on every request it dispatches
 * (see RemoteBridge.dispatchGrpcRequest); a request from a device never chooses
 * its own view.
 */
const REMOTE_VIEW_PREFIX = "remote:"

/** The view id of one paired device. Stable per device, so a reconnect keeps its conversation. */
export function remoteViewId(deviceId: string): string {
	return `${REMOTE_VIEW_PREFIX}${deviceId}`
}

/** True for a view id the bridge handed to a paired device. */
export function isRemoteViewId(viewId: string | undefined): viewId is string {
	return typeof viewId === "string" && viewId.startsWith(REMOTE_VIEW_PREFIX)
}
