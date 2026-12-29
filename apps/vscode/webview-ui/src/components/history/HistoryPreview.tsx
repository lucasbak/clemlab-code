import { StringRequest } from "@shared/proto/cline/common"
import { HostCommands } from "@shared/WebviewMessage"
import { ExternalLinkIcon } from "lucide-react"
import { memo, useMemo } from "react"
import { PLATFORM_CONFIG } from "@/config/platform.config"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"
import { formatRelativeTime } from "@/utils/format"

/** How many sessions the welcome screen lists before "View all". */
const RECENT_SESSION_COUNT = 4

type HistoryPreviewProps = {
	showHistoryView: () => void
}

/**
 * The welcome screen's "Recent sessions" list: the newest sessions by title,
 * each with how long ago it ran. Mirrors the paired remote UI's recents list
 * (transparent rows, muted tabular time, no cards) rather than the old
 * card stack with dates and cost chips.
 */
const HistoryPreview = ({ showHistoryView }: HistoryPreviewProps) => {
	const { taskHistory } = useExtensionState()
	const sessions = useMemo(() => taskHistory.filter((item) => item.ts && item.task), [taskHistory])
	const previewItems = useMemo(() => sessions.slice(0, RECENT_SESSION_COUNT), [sessions])

	const handleHistorySelect = (id: string) => {
		TaskServiceClient.showTaskWithId(StringRequest.create({ value: id })).catch((error) =>
			console.error("Error showing task:", error),
		)
	}

	// A conversation of its own editor tab: the sidebar keeps the one it shows.
	const handleOpenInNewTab = (id: string) => {
		PLATFORM_CONFIG.postMessage({ type: "host_command", command: HostCommands.OpenConversationInEditorTab, taskId: id })
	}

	if (previewItems.length === 0) {
		return null
	}

	return (
		<section aria-label="Recent sessions" className="flex flex-col">
			<div className="flex items-baseline justify-between px-2 mb-1">
				<h2 className="m-0 text-xs font-normal text-description">Recent sessions</h2>
				<button
					aria-label="View all history"
					className="bg-transparent border-0 p-0 text-xs text-description hover:text-foreground cursor-pointer"
					onClick={() => showHistoryView()}
					type="button">
					View all
				</button>
			</div>
			<ul className="m-0 p-0 list-none flex flex-col gap-0.5">
				{previewItems.map((item) => (
					<li className="flex items-center gap-1" key={item.id}>
						<button
							className="flex min-w-0 flex-1 items-center gap-3 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-sm text-foreground cursor-pointer hover:bg-list-hover"
							onClick={() => handleHistorySelect(item.id)}
							title={item.task}
							type="button">
							<span className="min-w-0 flex-1 truncate">{item.task}</span>
							<span className="shrink-0 text-xs text-description tabular-nums">{formatRelativeTime(item.ts)}</span>
						</button>
						<button
							aria-label="Open in new tab"
							className="shrink-0 rounded-md border-0 bg-transparent p-1 text-description cursor-pointer hover:bg-list-hover hover:text-foreground"
							onClick={() => handleOpenInNewTab(item.id)}
							title="Open in new tab"
							type="button">
							<ExternalLinkIcon className="size-3.5" />
						</button>
					</li>
				))}
			</ul>
		</section>
	)
}

export default memo(HistoryPreview)
