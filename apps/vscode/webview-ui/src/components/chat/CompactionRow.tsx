import type { ClineMessage } from "@shared/ExtensionMessage"
import { FoldVerticalIcon, LoaderCircleIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { formatCompactionLabel, parseCompactionInfo } from "./compaction"

/**
 * Divider row for context compaction progress and results — the webview
 * counterpart of the CLI's CompactionDividerRow. Shows a spinner while a
 * compaction is running; the same message (same ts) is updated in place to
 * its terminal state when it finishes.
 */
export const CompactionRow = ({ message }: { message: ClineMessage }) => {
	const info = parseCompactionInfo(message.text)
	if (!info) {
		// Virtuoso cannot handle zero-height items; render a spacer instead of null.
		return <div aria-hidden className="h-px" />
	}

	const inProgress = info.status === "started"
	const isFailed = info.status === "failed"
	const isMuted = info.status === "skipped" || info.status === "cancelled"

	return (
		<div
			className={cn("flex items-center gap-2 py-1.5 text-description", {
				"text-error": isFailed,
				"opacity-70": isMuted,
			})}>
			{inProgress ? (
				<LoaderCircleIcon className="size-2 shrink-0 animate-spin" />
			) : (
				<FoldVerticalIcon className="size-2 shrink-0" />
			)}
			<span className="min-w-0">
				{formatCompactionLabel(info)}
				{inProgress ? "…" : ""}
			</span>
			<div className="flex-1 min-w-4 border-t border-description/30" />
		</div>
	)
}

export default CompactionRow
