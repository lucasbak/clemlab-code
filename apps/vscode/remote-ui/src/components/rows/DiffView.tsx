import { useState } from "react"
import { type DiffLine, diffStats } from "../../lib/conversation"

interface DiffViewProps {
	lines: DiffLine[]
	/** Lines shown before the "show all" toggle (default 120). */
	initialLimit?: number
}

const SIGN: Record<DiffLine["kind"], string> = {
	add: "+",
	remove: "-",
	context: " ",
	hunk: " ",
}

export function DiffView({ lines, initialLimit = 120 }: DiffViewProps) {
	const [expanded, setExpanded] = useState(false)
	if (lines.length === 0) {
		return null
	}
	const limit = expanded ? lines.length : initialLimit
	const visible = lines.slice(0, limit)
	const hidden = lines.length - visible.length
	return (
		<div className="diff">
			{visible.map((line, index) => (
				<div className={`diff-line ${line.kind}`} key={index}>
					<span className="diff-sign">{SIGN[line.kind]}</span>
					<span className="diff-text">{line.text || " "}</span>
				</div>
			))}
			{hidden > 0 ? (
				<button className="link" onClick={() => setExpanded(true)} type="button">
					Show {hidden} more line{hidden === 1 ? "" : "s"}
				</button>
			) : null}
		</div>
	)
}

export function diffSummaryText(lines: DiffLine[]): string {
	const { adds, removes } = diffStats(lines)
	const parts: string[] = []
	if (adds > 0) {
		parts.push(`+${adds}`)
	}
	if (removes > 0) {
		parts.push(`-${removes}`)
	}
	return parts.join(" ")
}
