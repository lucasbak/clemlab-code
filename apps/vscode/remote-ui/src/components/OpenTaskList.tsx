import type { OpenTaskTab } from "../lib/conversation"

interface OpenTaskListProps {
	/** Open tabs, in the order they were opened (`ExtensionState.openTasks`). */
	tabs: OpenTaskTab[]
	/** Disables focus/close while an RPC is in flight. */
	busy: boolean
	/** True while the composer is drafting a task for a tab that does not exist yet. */
	draftTabOpen?: boolean
	onFocus: (id: string) => void
	onClose: (id: string) => void
}

const STATUS_LABEL: Record<OpenTaskTab["status"], string> = {
	running: "Running",
	"needs-input": "Needs input",
	idle: "Idle",
}

/**
 * Open conversations, as a list in the left nav.
 *
 * Replaces the inline tab strip: background conversations keep running while
 * another one is shown, so each row carries its own status dot; a row whose
 * session already ended is reopened from history when clicked. The list is
 * always there when something is open, and the draft placeholder shows the
 * conversation the composer's next send will start.
 */
export function OpenTaskList({ tabs, busy, draftTabOpen = false, onFocus, onClose }: OpenTaskListProps) {
	return (
		<div aria-label="Open conversations" className="nav-conv" role="list">
			{tabs.map((tab) => (
				<div className={`nav-conv-row${tab.focused ? " focused" : ""}`} key={tab.id} role="listitem">
					<button
						aria-current={tab.focused ? "true" : undefined}
						className="nav-conv-label"
						disabled={busy}
						onClick={() => {
							if (!tab.focused) {
								onFocus(tab.id)
							}
						}}
						title={tab.title}
						type="button">
						<span aria-hidden="true" className={`nav-conv-dot ${tab.status}`} />
						<span className="nav-conv-title">{tab.title}</span>
						<span className="sr-only">{` (${STATUS_LABEL[tab.status]})`}</span>
					</button>
					<button
						aria-label={`Close conversation ${tab.title}`}
						className="nav-conv-close"
						disabled={busy}
						onClick={() => onClose(tab.id)}
						title="Close conversation"
						type="button">
						×
					</button>
				</div>
			))}
			{draftTabOpen ? (
				<div className="nav-conv-row focused" role="listitem">
					<span aria-hidden="true" className="nav-conv-dot idle" />
					<span className="nav-conv-title">New task</span>
				</div>
			) : null}
		</div>
	)
}
