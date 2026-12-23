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

/**
 * Composer chip for live subagent runs (`ExtensionState.subagentRuns`). Hidden
 * while no subagent has run in this task; clicking lists the runs with their
 * status and model.
 */
export const AgentsChip = () => {
	const { subagentRuns } = useExtensionState()
	const [isOpen, setIsOpen] = useState(false)
	const wrapperRef = useRef<HTMLDivElement>(null)

	useClickAway(wrapperRef, () => setIsOpen(false))

	const runs = subagentRuns ?? []
	if (runs.length === 0) {
		return null
	}

	const activeCount = runs.filter((run) => run.status === "running" || run.status === "pending").length

	return (
		<div className="relative inline-flex" ref={wrapperRef}>
			<button
				aria-expanded={isOpen}
				aria-label="Subagent runs"
				className={cn(
					"inline-flex items-center gap-1 h-5 px-1.5 rounded-full border text-xs whitespace-nowrap cursor-pointer transition-colors",
					activeCount > 0 || isOpen
						? "border-brand/40 bg-brand-soft text-foreground"
						: "border-border-panel bg-transparent text-description hover:text-foreground",
				)}
				data-testid="agents-chip"
				onClick={() => setIsOpen((prev) => !prev)}
				title={`${runs.length} subagent run${runs.length === 1 ? "" : "s"}`}
				type="button">
				<BotIcon className="size-2.5" />
				<span>Agents · {runs.length}</span>
				{activeCount > 0 && <span className="size-1 rounded-full bg-warning" />}
			</button>
			{isOpen && (
				<div
					className="absolute bottom-full left-0 z-30 mb-1 w-64 max-w-[calc(100vw-2rem)] rounded-md border border-border-panel bg-(--vscode-sidebar-background) p-1.5 shadow-lg flex flex-col gap-1"
					data-testid="agents-chip-panel">
					{runs.map((run) => (
						<div className="flex items-center gap-1.5 text-xs min-w-0" key={run.id}>
							<span className={cn("size-1 rounded-full shrink-0", STATUS_DOT[run.status] ?? "bg-description")} />
							<span className="truncate flex-1 min-w-0">{run.name}</span>
							{run.modelId ? (
								<span className="text-description shrink-0 max-w-28 truncate font-mono" title={run.modelId}>
									{run.modelId}
								</span>
							) : null}
							<span className="text-description shrink-0">{run.status}</span>
						</div>
					))}
				</div>
			)}
		</div>
	)
}
