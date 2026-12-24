import type { AgentSnapshot, SubagentRunSummary } from "@shared/ExtensionMessage"
import { BotIcon } from "lucide-react"
import { useRef, useState } from "react"
import { useClickAway } from "react-use"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"

const STATUS_DOT: Record<string, string> = {
	pending: "bg-description",
	running: "bg-warning",
	completed: "bg-success",
	failed: "bg-error",
	cancelled: "bg-description",
}

interface AgentChipEntry {
	id: string
	name: string
	detail?: string
	modelId?: string
	status: string
}

function entriesFromAgents(agents: AgentSnapshot[]): AgentChipEntry[] {
	return agents.map((agent) => ({
		id: agent.id,
		name: agent.role === "main" ? "Agent" : agent.role,
		detail: agent.currentStep ?? agent.subject,
		modelId: agent.modelId,
		status: agent.status,
	}))
}

function entriesFromRuns(runs: SubagentRunSummary[]): AgentChipEntry[] {
	return runs.map((run) => ({
		id: run.id,
		name: run.name,
		detail: run.latestToolCall ?? run.prompt,
		modelId: run.modelId,
		status: run.status,
	}))
}

/**
 * Composer chip for the conversation's live agents (`ExtensionState.agents`):
 * the conversation's own agent plus every subagent it delegated to. Hidden
 * while nothing is running and no subagent has run in this task; clicking
 * lists the agents with their status, current step and model.
 */
export const AgentsChip = () => {
	const { agents, subagentRuns } = useExtensionState()
	const [isOpen, setIsOpen] = useState(false)
	const wrapperRef = useRef<HTMLDivElement>(null)

	useClickAway(wrapperRef, () => setIsOpen(false))

	const runs = subagentRuns ?? []
	// `agents` covers the main agent too, so it is the source once it has data;
	// older snapshots only carry the subagent run list.
	const entries = agents && agents.length > 0 ? entriesFromAgents(agents) : entriesFromRuns(runs)
	const activeCount = entries.filter((entry) => entry.status === "running" || entry.status === "pending").length
	if (entries.length === 0 || (activeCount === 0 && runs.length === 0 && !isOpen)) {
		return null
	}

	return (
		<div className="relative inline-flex" ref={wrapperRef}>
			<button
				aria-expanded={isOpen}
				aria-label="Agents"
				className={cn(
					"inline-flex items-center gap-1 h-5 px-1.5 rounded-full border text-xs whitespace-nowrap cursor-pointer transition-colors",
					activeCount > 0 || isOpen
						? "border-brand/40 bg-brand-soft text-foreground"
						: "border-border-panel bg-transparent text-description hover:text-foreground",
				)}
				data-testid="agents-chip"
				onClick={() => setIsOpen((prev) => !prev)}
				title={`${entries.length} agent${entries.length === 1 ? "" : "s"}`}
				type="button">
				{activeCount > 0 ? <span className="size-1 rounded-full bg-warning" /> : <BotIcon className="size-2.5" />}
				<span>
					{entries.length} agent{entries.length === 1 ? "" : "s"}
				</span>
			</button>
			{isOpen && (
				<div
					className="absolute bottom-full left-0 z-30 mb-1 w-64 max-w-[calc(100vw-2rem)] rounded-md border border-border-panel bg-(--vscode-sidebar-background) p-1.5 shadow-lg flex flex-col gap-1"
					data-testid="agents-chip-panel">
					{entries.map((entry) => (
						<div className="flex items-center gap-1.5 text-xs min-w-0" key={entry.id}>
							<span className={cn("size-1 rounded-full shrink-0", STATUS_DOT[entry.status] ?? "bg-description")} />
							<span className="truncate shrink-0 max-w-24">{entry.name}</span>
							{entry.detail ? (
								<span className="truncate flex-1 min-w-0 text-description">{entry.detail}</span>
							) : null}
							{entry.modelId ? (
								<span className="text-description shrink-0 max-w-28 truncate font-mono" title={entry.modelId}>
									{entry.modelId}
								</span>
							) : null}
							<span className="text-description shrink-0">{entry.status}</span>
						</div>
					))}
				</div>
			)}
		</div>
	)
}
