import { useCallback, useEffect, useRef, useState } from "react"
import { formatRelativeTime } from "../../lib/conversation"

interface MessageMetaProps {
	text: string
	/** Wall-clock ms of the row's creation; absent for rows rehydrated from history. */
	createdAt?: number
}

/** Two overlapping sheets — drawn inline so it does not depend on a font glyph. */
function CopyIcon() {
	return (
		<svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
			<rect height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" width="8.5" x="2" y="2" />
			<path d="M5.5 13.5H12A1.5 1.5 0 0 0 13.5 12V5.5" stroke="currentColor" strokeLinecap="round" strokeWidth="1.3" />
		</svg>
	)
}

/** Copy button + relative timestamp, shown under an assistant message. */
export function MessageMeta({ text, createdAt }: MessageMetaProps) {
	const [copied, setCopied] = useState(false)
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

	useEffect(() => {
		return () => {
			if (timer.current) {
				clearTimeout(timer.current)
			}
		}
	}, [])

	const copy = useCallback(() => {
		if (!text) {
			return
		}
		const clipboard = navigator.clipboard
		if (!clipboard?.writeText) {
			return
		}
		void clipboard.writeText(text).then(
			() => {
				setCopied(true)
				if (timer.current) {
					clearTimeout(timer.current)
				}
				timer.current = setTimeout(() => setCopied(false), 1500)
			},
			() => undefined,
		)
	}, [text])

	const time = formatRelativeTime(createdAt)
	if (!text && !time) {
		return null
	}
	return (
		<div className="msg-meta">
			{time ? <span className="msg-meta-time">{time}</span> : null}
			{text ? (
				<button
					aria-label={copied ? "Copied" : "Copy message"}
					className={`msg-copy${copied ? " copied" : ""}`}
					onClick={copy}
					title={copied ? "Copied" : "Copy message"}
					type="button">
					{copied ? "✓" : <CopyIcon />}
				</button>
			) : null}
		</div>
	)
}
