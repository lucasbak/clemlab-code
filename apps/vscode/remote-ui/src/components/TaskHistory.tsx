import type { HistoryItem } from "../lib/conversation"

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

/** Newest first, filtered by the search query (matches the task title). */
function recentItems(items: HistoryItem[], query: string): HistoryItem[] {
	const needle = query.trim().toLowerCase()
	return items
		.filter((item) => !needle || (item.task ?? "").toLowerCase().includes(needle))
		.slice()
		.sort((a, b) => b.ts - a.ts)
}

export function TaskHistory({ items, currentTaskId, onSelect, query = "", running }: TaskHistoryProps) {
	const rows = recentItems(items, query)
	if (rows.length === 0) {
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
			{rows.map((item) => {
				const active = item.id === currentTaskId
				return (
					<button
						className={`history-item${active ? " active" : ""}`}
						key={item.id}
						onClick={() => onSelect(item.id)}
						title={item.task || undefined}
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
	)
}
