import { HostCommands } from "@shared/WebviewMessage"
import { SmartphoneIcon } from "lucide-react"
import { PLATFORM_CONFIG } from "@/config/platform.config"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"

/**
 * Composer chip for the opt-in remote-control bridge. Shows whether the bridge is
 * armed (and how many devices are attached) from `ExtensionState.remoteControl`,
 * and opens the "Pair a device" QR panel in the host on click.
 */
export const RemoteControlChip = () => {
	const { remoteControl } = useExtensionState()
	const armed = remoteControl?.armed ?? false
	const devices = remoteControl?.connectedDevices ?? 0
	const port = remoteControl?.port ?? 0

	const label = armed ? (devices > 0 ? `Remote · ${devices}` : `Remote :${port}`) : "Remote"

	return (
		<button
			aria-label={
				armed ? `Remote control armed on port ${port} — pair a device` : "Pair a device to control this session remotely"
			}
			className={cn(
				"inline-flex items-center gap-1 h-5 px-1.5 rounded-full border text-xs whitespace-nowrap cursor-pointer transition-colors",
				armed
					? "border-brand/40 bg-brand-soft text-foreground"
					: "border-border-panel bg-transparent text-description hover:text-foreground",
			)}
			data-testid="remote-control-chip"
			onClick={() => PLATFORM_CONFIG.postMessage({ type: "host_command", command: HostCommands.RemotePair })}
			title={armed ? `Remote control armed on port ${port}` : "Pair a device to control this session from your phone"}
			type="button">
			<SmartphoneIcon className="size-2.5" />
			<span>{label}</span>
			{armed && <span className={cn("size-1 rounded-full", devices > 0 ? "bg-success" : "bg-warning")} />}
		</button>
	)
}
