import { CopyButton } from "@/components/common/CopyButton"
import { cn } from "@/lib/utils"

interface MessageActionsProps {
	/** Text the copy button puts on the clipboard. */
	text?: string
	/** Message timestamp (epoch ms), shown as a local clock time. */
	ts?: number
	className?: string
}

/** Local clock time for a message timestamp ("14:05"), or "" when unusable. */
export function formatMessageTime(ts: number | undefined): string {
	if (ts === undefined) {
		return ""
	}
	const date = new Date(ts)
	if (Number.isNaN(date.getTime())) {
		return ""
	}
	return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

/**
 * Per-assistant-message action row: copy + clock time. Revealed on hover or
 * keyboard focus of the enclosing `group` (ChatRow's WithCopyButton wrapper).
 */
export const MessageActions = ({ text, ts, className }: MessageActionsProps) => {
	const time = formatMessageTime(ts)
	if (!text && !time) {
		return null
	}

	return (
		<div
			className={cn(
				"flex items-center gap-1 mt-1 text-xs text-description opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity",
				className,
			)}
			data-testid="message-actions">
			{text && <CopyButton ariaLabel="Copy message" className="scale-75" textToCopy={text} />}
			{time && <span className="select-none tabular-nums">{time}</span>}
		</div>
	)
}
