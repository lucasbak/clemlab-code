import { type HistoryItem, projectName } from "../lib/conversation"

interface TaskHistoryProps {
	items: HistoryItem[]
	currentTaskId?: string
	onSelect: (id: string) => void
	/** Case-insensitive filter on the task title. */
	query?: string
	/** True while the current task is working (shown as a pulse next to it). */
	running?: boolean
}

/** "just now", "12m", "3h", "2d" — compact enough for a narrow sidebar. */
function relativeTime(ts: number): string {
	if (!ts) {
		return ""
	}
	const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000))
	if (seconds < 60) {
		return "just now"
	}
	const minutes = Math.round(seconds / 60)
	if (minutes < 60) {
		return `${minutes}m`
	}
	const hours = Math.round(minutes / 60)
	if (hours < 24) {
		return `${hours}h`
	}
	const days = Math.round(hours / 24)
	if (days < 30) {
		return `${days}d`
	}
	try {
		return new Date(ts).toLocaleDateString()
	} catch {
		return ""
	}
}

interface HistoryGroup {
	project: string
	items: HistoryItem[]
}

/** Tasks grouped under the project they were started in, newest first. */
function groupByProject(items: HistoryItem[], query: string): HistoryGroup[] {
	const needle = query.trim().toLowerCase()
	const groups = new Map<string, HistoryItem[]>()
	for (const item of items) {
		if (needle && !(item.task ?? "").toLowerCase().includes(needle)) {
			continue
		}
		const project = projectName(item.cwdOnTaskInitialization) || "Other tasks"
		const bucket = groups.get(project)
		if (bucket) {
			bucket.push(item)
		} else {
			groups.set(project, [item])
		}
	}
	return [...groups.entries()]
		.map(([project, groupItems]) => ({
			project,
			items: groupItems.sort((a, b) => b.ts - a.ts),
		}))
		.sort((a, b) => (b.items[0]?.ts ?? 0) - (a.items[0]?.ts ?? 0))
}

export function TaskHistory({ items, currentTaskId, onSelect, query = "", running }: TaskHistoryProps) {
	const groups = groupByProject(items, query)
	if (groups.length === 0) {
		return (
			<div className="history">
				<div className="history-empty muted small">
					{query.trim() ? `No tasks match “${query.trim()}”.` : "No task history yet."}
				</div>
			</div>
		)
	}
	return (
		<div className="history">
			{groups.map((group) => (
				<div className="history-group" key={group.project}>
					<div className="history-group-head">
						<span className="history-group-name">{group.project}</span>
						<span className="history-group-count">{group.items.length}</span>
					</div>
					{group.items.map((item) => {
						const active = item.id === currentTaskId
						return (
							<button
								className={`history-item${active ? " active" : ""}`}
								key={item.id}
								onClick={() => onSelect(item.id)}
								type="button">
								<span className="history-item-title">{item.task || "(no prompt)"}</span>
								<span className="history-item-meta">
									{active && running ? <span className="pulse-dot" /> : null}
									{relativeTime(item.ts)}
								</span>
							</button>
						)
					})}
				</div>
			))}
		</div>
	)
}
