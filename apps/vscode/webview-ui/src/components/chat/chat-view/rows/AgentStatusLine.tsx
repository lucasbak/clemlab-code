import type { AgentSnapshot } from "@shared/ExtensionMessage"
import { useEffect, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"

/**
 * The live "what is the agent doing right now" line under the transcript.
 *
 * Mirrors the pattern of the best agent UIs: three pulsing dots, a verb for the
 * current step, and how long this agent has been running. The clock ticks
 * locally from the agent's `startedAt` — no state posts while it counts.
 */

/** "45s", "4m 25s", "1h 02m" — the elapsed clock next to the status label. */
export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000))
	if (totalSeconds < 60) {
		return `${totalSeconds}s`
	}
	const minutes = Math.floor(totalSeconds / 60)
	const seconds = totalSeconds % 60
	if (minutes < 60) {
		return `${minutes}m ${String(seconds).padStart(2, "0")}s`
	}
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`
}

/** The agent whose work the status line describes: a running one, main first. */
export function pickActiveAgent(agents: AgentSnapshot[] | undefined): AgentSnapshot | undefined {
	if (!agents || agents.length === 0) {
		return undefined
	}
	const running = agents.filter((agent) => agent.status === "running" || agent.status === "pending")
	const pool = running.length > 0 ? running : agents
	return pool.find((agent) => !agent.parentId) ?? pool.reduce((a, b) => (b.startedAt > a.startedAt ? b : a))
}

const TOOL_LABELS: Record<string, string> = {
	read_files: "Reading files",
	search_codebase: "Searching the codebase",
	run_commands: "Running a command",
	fetch_web_content: "Fetching",
	apply_patch: "Editing",
	editor: "Editing",
	spawn_agent: "Delegating",
	ask_question: "Asking",
}

/** Verb for the current step: a tool label when one is in flight, else the step. */
export function statusLabel(agent: AgentSnapshot | undefined): string {
	const step = agent?.currentStep
	if (!step || step === "Thinking") {
		return "Brewing"
	}
	if (step === "Writing") {
		return "Writing"
	}
	return TOOL_LABELS[step] ?? step
}

interface AgentStatusLineProps {
	/** Clock source, injectable for tests. */
	now?: () => number
}

export function AgentStatusLine({ now = () => Date.now() }: AgentStatusLineProps) {
	const { agents } = useExtensionState()
	const active = pickActiveAgent(agents)
	const [clock, setClock] = useState(now)

	useEffect(() => {
		if (!active) {
			return
		}
		const timer = setInterval(() => setClock(now()), 1000)
		return () => clearInterval(timer)
	}, [active, now])

	const label = statusLabel(active)
	const elapsed = active ? formatElapsed(clock - active.startedAt) : undefined

	return (
		<div className="row agent-status" data-testid="agent-status">
			<span aria-hidden className="agent-status-dots">
				<i />
				<i />
				<i />
			</span>
			<span className="agent-status-label">{label}…</span>
			{elapsed ? <span className="agent-status-elapsed">{elapsed}</span> : null}
		</div>
	)
}
