import type { OpenTaskTab } from "../lib/conversation"

interface TaskTabsProps {
	/** Open tabs, in the order they were opened (`ExtensionState.openTasks`). */
	tabs: OpenTaskTab[]
	/** Disables focus/close while an RPC is in flight. */
	busy: boolean
	/** True while the composer is drafting a task for a tab that does not exist yet. */
	draftTabOpen?: boolean
	onFocus: (id: string) => void
	onClose: (id: string) => void
	onNewTab: () => void
}

const STATUS_LABEL: Record<OpenTaskTab["status"], string> = {
	running: "Running",
	"needs-input": "Needs input",
	idle: "Idle",
}

/**
 * Open task tabs. Mirrors the VS Code webview's tab bar: background tabs keep
 * running while another tab is shown, so each tab carries its own status dot;
 * a tab whose session already ended is reopened from history when clicked.
 *
 * The strip stays on screen even with no shared conversation, so `+` is always
 * there to start a new one — the same always-visible strip the VS Code webview
 * now shows.
 */
export function TaskTabs({ tabs, busy, draftTabOpen = false, onFocus, onClose, onNewTab }: TaskTabsProps) {
	return (
		<div aria-label="Open tasks" className="task-tabs" role="tablist">
			{tabs.map((tab) => (
				<div className={`task-tab${tab.focused ? " focused" : ""}`} key={tab.id} role="presentation">
					<button
						aria-selected={tab.focused}
						className="task-tab-label"
						disabled={busy}
						onClick={() => {
							if (!tab.focused) {
								onFocus(tab.id)
							}
						}}
						role="tab"
						title={tab.title}
						type="button">
						<span aria-hidden="true" className={`task-tab-dot ${tab.status}`} />
						<span className="task-tab-title">{tab.title}</span>
						<span className="sr-only">{` (${STATUS_LABEL[tab.status]})`}</span>
					</button>
					<button
						aria-label={`Close tab ${tab.title}`}
						className="task-tab-close"
						disabled={busy}
						onClick={() => onClose(tab.id)}
						title="Close tab"
						type="button">
						×
					</button>
				</div>
			))}
			{draftTabOpen ? (
				<div className="task-tab focused" role="presentation">
					<span aria-hidden="true" className="task-tab-dot idle" />
					<span className="task-tab-title">New task</span>
				</div>
			) : null}
			<button
				aria-label="New tab"
				className="task-tab-new"
				disabled={busy}
				onClick={onNewTab}
				title="New tab"
				type="button">
				+
			</button>
		</div>
	)
}
