import { useCallback, useEffect, useState } from "react"
import { clearChosenMachine, loadMachines, type PlatformConfig, type PlatformMachine } from "../lib/platform"

interface MachinePickerProps {
	config: PlatformConfig
	/** The machine the user was last driving here, preselected when it is still usable. */
	initial?: string | null
	error: string | null
	onPick: (machine: PlatformMachine) => void
}

function when(value?: string): string {
	if (!value) {
		return ""
	}
	const at = new Date(value)
	if (Number.isNaN(at.getTime())) {
		return ""
	}
	const seconds = Math.max(0, Math.round((Date.now() - at.getTime()) / 1000))
	if (seconds < 60) {
		return "just now"
	}
	const minutes = Math.round(seconds / 60)
	if (minutes < 60) {
		return `${minutes}m ago`
	}
	const hours = Math.round(minutes / 60)
	if (hours < 24) {
		return `${hours}h ago`
	}
	return `${Math.round(hours / 24)}d ago`
}

/**
 * Which machine to drive (platform mode, ADR-0037).
 *
 * The platform holds the conversation's mirror; the conversation itself stays on
 * the machine. Nothing connects to the workstation: picking a machine opens the
 * relay, which the platform carries down the machine's own tunnel. A machine the
 * user has not allowed the platform to drive is listed but cannot be picked.
 */
export function MachinePicker({ config, initial, error, onPick }: MachinePickerProps) {
	const [machines, setMachines] = useState<PlatformMachine[] | null>(null)
	const [localError, setLocalError] = useState<string | null>(null)

	const refresh = useCallback(async () => {
		setLocalError(null)
		try {
			setMachines(await loadMachines(config))
		} catch (err) {
			setLocalError(err instanceof Error ? err.message : String(err))
		}
	}, [config])

	useEffect(() => {
		void refresh()
	}, [refresh])

	// A machine named in the address bar (`/code/app/?machine_id=…`, the dashboard's "Open" link) is picked
	// at once, unless it is not usable from here: then the list explains why instead of failing on connect.
	useEffect(() => {
		if (!initial || !machines) {
			return
		}
		const chosen = machines.find((m) => m.machine_id === initial)
		if (chosen?.live && chosen.relay) {
			onPick(chosen)
		} else if (chosen) {
			clearChosenMachine()
		}
	}, [initial, machines, onPick])

	const message = localError ?? error

	return (
		<div className="screen">
			<div className="pair-card">
				<h1>Drive a machine</h1>
				<p className="muted small" style={{ margin: 0 }}>
					Your editor keeps the conversation; this page drives it through the platform, down the machine's own tunnel.
					Nothing connects to your workstation.
				</p>

				{machines === null && !message ? <p className="muted small">Loading your machines…</p> : null}

				{machines?.length === 0 ? (
					<p className="muted small">
						No machine has connected to the platform yet. Sign in from Clemlab Code in VS Code and it appears here.
					</p>
				) : null}

				{machines && machines.length > 0 ? (
					<div className="machine-list">
						{machines.map((machine) => {
							const usable = machine.live && machine.relay
							return (
								<button
									className={usable ? "machine-row" : "machine-row off"}
									disabled={!usable}
									key={machine.machine_id}
									onClick={() => onPick(machine)}
									type="button">
									<strong>{machine.machine_label || machine.machine_id.slice(0, 8)}</strong>
									<span className="muted small">
										{!machine.live
											? `Offline${machine.last_seen_at ? ` · ${when(machine.last_seen_at)}` : ""}`
											: machine.relay
												? "Live · the platform may drive it"
												: "Live · the platform is not allowed to drive it (turn on clemlab-code.platform.relay in VS Code)"}
									</span>
								</button>
							)
						})}
					</div>
				) : null}

				{message ? <div className="error">{message}</div> : null}

				<button onClick={() => void refresh()} type="button">
					Refresh
				</button>
			</div>
		</div>
	)
}
