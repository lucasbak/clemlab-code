import type { HistoryItem } from "../lib/conversation"

interface TaskHistoryProps {
	items: HistoryItem[]
	currentTaskId?: string
	onSelect: (id: string) => void
	onNewTask: () => void
}

function formatWhen(ts: number): string {
	if (!ts) {
		return ""
	}
	try {
		return new Date(ts).toLocaleString()
	} catch {
		return ""
	}
}

export function TaskHistory({ items, currentTaskId, onSelect, onNewTask }: TaskHistoryProps) {
	return (
		<div className="history">
			<button className="history-item" onClick={onNewTask} type="button">
				<div className="title">+ New task</div>
			</button>
			{items.length === 0 ? <div className="history-item muted small">No task history yet.</div> : null}
			{items.map((item) => (
				<button
					className="history-item"
					key={item.id}
					onClick={() => onSelect(item.id)}
					style={item.id === currentTaskId ? { background: "#1c2a3a" } : undefined}
					type="button">
					<div className="title">{item.task || "(no prompt)"}</div>
					<div className="muted small">{formatWhen(item.ts)}</div>
				</button>
			))}
		</div>
	)
}
