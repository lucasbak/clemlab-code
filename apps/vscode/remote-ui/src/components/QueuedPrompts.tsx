import { attachmentCountLabel, type QueuedPrompt, queuedSummary } from "../lib/conversation"

interface QueuedPromptsProps {
	items: QueuedPrompt[]
	/** Disables the cancel buttons while an RPC is in flight. */
	busy: boolean
	onCancel: (id: string) => void
}

/**
 * Follow-up prompts the SDK is holding behind the running turn. Each one can be
 * cancelled before it starts; mirrors the VS Code webview's QueuedPrompts.
 */
export function QueuedPrompts({ items, busy, onCancel }: QueuedPromptsProps) {
	if (items.length === 0) {
		return null
	}
	return (
		<div className="queued-strip">
			<div className="queued-head">
				<span aria-hidden="true">◷</span>
				<span>{queuedSummary(items)}</span>
			</div>
			{items.map((item) => {
				const attachments = attachmentCountLabel(item.attachmentCount)
				return (
					<div className="queued-item" key={item.id}>
						<span className="queued-item-text">{item.prompt || "(no prompt)"}</span>
						{attachments ? <span className="queued-item-meta">{attachments}</span> : null}
						<button
							aria-label="Cancel queued message"
							className="queued-cancel"
							disabled={busy}
							onClick={() => onCancel(item.id)}
							title="Cancel queued message"
							type="button">
							×
						</button>
					</div>
				)
			})}
		</div>
	)
}
