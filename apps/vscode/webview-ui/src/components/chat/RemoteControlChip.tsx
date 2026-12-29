import { SetTaskRemoteControlRequest } from "@shared/proto/cline/task"
import { HostCommands } from "@shared/WebviewMessage"
import { SmartphoneIcon } from "lucide-react"
import { useState } from "react"
import { PLATFORM_CONFIG } from "@/config/platform.config"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { TaskServiceClient } from "@/services/grpc-client"

/**
 * Per-conversation remote-control switch, in the composer of the conversation it
 * governs. `ExtensionState.remoteControl` says whether the bridge is listening
 * and how many devices are attached; `openTasks[].remote` is this conversation's
 * own switch, so one tab can be shared with paired devices while another is not.
 *
 * Turning the switch on arms the bridge when nothing is listening yet (the host
 * does that); turning it off releases a bridge that only switches had armed.
 */
export const RemoteControlChip = () => {
	const { remoteControl, openTasks } = useExtensionState()
	const focusedTab = openTasks?.find((tab) => tab.focused)
	const shared = focusedTab?.remote === true
	const sharedCount = openTasks?.filter((tab) => tab.remote === true).length ?? 0
	const armed = remoteControl?.armed ?? false
	const devices = remoteControl?.connectedDevices ?? 0
	const port = remoteControl?.port ?? 0
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | undefined>(undefined)

	// The port is an implementation detail of the bridge; what the user cares
	// about is how many conversations are switched on for remote devices. The dot
	// next to the label says whether a device is attached right now.
	const label = sharedCount > 0 ? `Remote · ${sharedCount}` : "Remote"
	const deviceSummary = devices === 1 ? "1 device connected" : `${devices} devices connected`
	const sharedSummary = sharedCount === 1 ? "1 conversation shared" : `${sharedCount} conversations shared`

	const toggle = async () => {
		if (!focusedTab || busy) {
			return
		}
		setBusy(true)
		setError(undefined)
		try {
			await TaskServiceClient.setTaskRemoteControl(
				SetTaskRemoteControlRequest.create({ taskId: focusedTab.id, enabled: !shared }),
			)
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err))
		} finally {
			setBusy(false)
		}
	}

	const title = error
		? error
		: shared
			? `Remote control is on for this conversation${armed ? ` — bridge armed on port ${port}, ${deviceSummary}` : ""} (${sharedSummary}). Click to turn it off.`
			: focusedTab
				? `Share this conversation with paired remote devices${sharedCount > 0 ? ` (${sharedSummary})` : ""}`
				: "Open a conversation to share it with paired remote devices"

	return (
		<span className="inline-flex items-center gap-0.5">
			<button
				aria-busy={busy}
				aria-label={
					shared
						? `Remote control is on for this conversation (${sharedSummary}${armed ? `, bridge armed on port ${port}, ${deviceSummary}` : ""}) — turn it off`
						: "Share this conversation with paired remote devices"
				}
				aria-pressed={shared}
				className={cn(
					"inline-flex items-center gap-1 h-5 px-1.5 rounded-full border text-xs whitespace-nowrap cursor-pointer transition-colors disabled:cursor-default disabled:opacity-60",
					shared
						? "border-brand/40 bg-brand-soft text-foreground"
						: "border-border-panel bg-transparent text-description hover:text-foreground",
					error && "border-error",
				)}
				data-testid="remote-control-chip"
				disabled={!focusedTab || busy}
				onClick={() => void toggle()}
				title={title}
				type="button">
				<SmartphoneIcon className="size-2.5" />
				<span>{label}</span>
				{shared && <span className={cn("size-1 rounded-full", devices > 0 ? "bg-success" : "bg-warning")} />}
			</button>
			{shared && (
				<button
					aria-label="Pair a device to control this conversation from your phone"
					className="inline-flex items-center h-5 px-1 rounded-full border border-border-panel bg-transparent text-description hover:text-foreground cursor-pointer text-xs"
					data-testid="remote-control-pair"
					onClick={() => PLATFORM_CONFIG.postMessage({ type: "host_command", command: HostCommands.RemotePair })}
					title="Pair a device"
					type="button">
					QR
				</button>
			)}
		</span>
	)
}
