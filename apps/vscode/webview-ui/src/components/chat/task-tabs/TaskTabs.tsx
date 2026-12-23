import type { OpenTaskTab } from "@shared/ExtensionMessage"
import { PlusIcon, SmartphoneIcon, XIcon } from "lucide-react"
import type React from "react"
import { cn } from "@/lib/utils"

interface TaskTabsProps {
	/** Open tabs, in the order they were opened (see ExtensionState.openTasks). */
	tabs: OpenTaskTab[]
	/** Brings a tab to the task view. The tab it leaves keeps running in the background. */
	onFocus: (id: string) => void
	/** Closes one tab, ending only that tab's session. */
	onClose: (id: string) => void
	/** Starts a task in a new tab: the composer drafts a task the next send creates there. */
	onNewTab: () => void
	/** True while the composer is drafting a task for a tab that does not exist yet. */
	draftTabOpen?: boolean
}

const STATUS_DOT_CLASS: Record<OpenTaskTab["status"], string> = {
	running: "bg-success",
	"needs-input": "bg-warning",
	idle: "bg-description",
}

const STATUS_LABEL: Record<OpenTaskTab["status"], string> = {
	running: "Running",
	"needs-input": "Needs input",
	idle: "Idle",
}

/**
 * The task view's tab bar: one tab per live session. Background tabs keep
 * running while another tab is shown, so each tab carries its own status dot;
 * a tab whose session already ended is reopened from history when clicked.
 *
 * The bar is always on screen — including on the welcome screen, where the
 * `+` is the only way to open a second conversation — the same always-visible
 * strip the paired remote UI and the Claude Code panel show.
 */
export const TaskTabs: React.FC<TaskTabsProps> = ({ tabs, onFocus, onClose, onNewTab, draftTabOpen = false }) => {
	return (
		<div
			aria-label="Open tasks"
			className="flex items-center gap-1 border-b border-editor-group-border px-2 py-1 overflow-x-auto shrink-0"
			role="tablist">
			{tabs.map((tab) => (
				<div
					className={cn(
						"group flex items-center gap-1 rounded-t border-b-2 max-w-48 min-w-0 shrink-0 text-xs",
						tab.focused
							? "border-brand bg-muted text-foreground"
							: "border-transparent text-description hover:bg-list-hover",
					)}
					key={tab.id}
					role="presentation">
					<button
						aria-selected={tab.focused}
						className="flex items-center gap-1.5 min-w-0 flex-1 py-1 pl-2 text-left cursor-pointer bg-transparent border-0 text-inherit"
						onClick={() => {
							if (!tab.focused) {
								onFocus(tab.id)
							}
						}}
						role="tab"
						title={tab.title}
						type="button">
						<span aria-hidden="true" className={cn("size-1.5 rounded-full shrink-0", STATUS_DOT_CLASS[tab.status])} />
						<span className="truncate">{tab.title}</span>
						{tab.remote && (
							<>
								<SmartphoneIcon
									aria-hidden="true"
									className="size-2.5 shrink-0 opacity-70"
									data-testid="tab-remote-icon"
								/>
								<span className="sr-only"> (shared with remote devices)</span>
							</>
						)}
						<span className="sr-only">{` (${STATUS_LABEL[tab.status]})`}</span>
					</button>
					<button
						aria-label={`Close tab ${tab.title}`}
						className="shrink-0 py-1 pr-2 cursor-pointer bg-transparent border-0 text-inherit opacity-60 hover:opacity-100"
						onClick={() => onClose(tab.id)}
						title="Close tab"
						type="button">
						<XIcon className="size-3" />
					</button>
				</div>
			))}
			{draftTabOpen && (
				<div
					className="flex items-center gap-1.5 rounded-t border-b-2 border-brand bg-muted px-2 py-1 text-xs text-foreground max-w-48 shrink-0"
					role="presentation">
					<span aria-hidden="true" className="size-1.5 rounded-full shrink-0 bg-description" />
					<span className="truncate">New task</span>
				</div>
			)}
			<button
				aria-label="New tab"
				className="shrink-0 ml-0.5 p-1 rounded cursor-pointer bg-transparent border-0 text-inherit opacity-70 hover:opacity-100 hover:bg-list-hover"
				onClick={onNewTab}
				title="New tab"
				type="button">
				<PlusIcon className="size-3.5" />
			</button>
		</div>
	)
}
