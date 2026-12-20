import { useState } from "react"

interface ReasoningRowProps {
	text: string | undefined
	partial?: boolean
}

/** Collapsible "thinking" block; collapsed by default to keep the transcript scannable. */
export function ReasoningRow({ text, partial }: ReasoningRowProps) {
	const [open, setOpen] = useState(false)
	const body = text?.trim() ?? ""
	return (
		<div className="row reasoning-row">
			<button className="row-head" onClick={() => setOpen((value) => !value)} type="button">
				<span className="row-chevron">{open ? "▾" : "▸"}</span>
				<span className="row-verb">{partial ? "Thinking…" : "Thought"}</span>
				{partial ? <span className="spinner tiny" /> : <span className="muted small">{body.length} chars</span>}
			</button>
			{open ? <div className="reasoning-body">{body || "(empty)"}</div> : null}
		</div>
	)
}
