import { useState } from "react"
import { parseJson } from "../../lib/conversation"

interface FallbackRowProps {
	label: string
	text: string | undefined
}

/** Renders row kinds the UI does not know yet: collapsed raw payload. */
export function FallbackRow({ label, text }: FallbackRowProps) {
	const [open, setOpen] = useState(false)
	const parsed = parseJson<unknown>(text)
	const body = parsed ? JSON.stringify(parsed, null, 2) : (text ?? "")
	return (
		<div className="row fallback-row">
			<button className="row-head" onClick={() => setOpen((value) => !value)} type="button">
				<span className="row-chevron">{open ? "▾" : "▸"}</span>
				<span className="row-verb">{label}</span>
				{!open && body ? (
					<span className="muted small mono ellipsis">{body.replace(/\s+/g, " ").slice(0, 120)}</span>
				) : null}
			</button>
			{open ? <pre className="code">{body || "(empty)"}</pre> : null}
		</div>
	)
}
