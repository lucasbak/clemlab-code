interface DividerRowProps {
	label: string
	tone?: "muted" | "error"
}

export function DividerRow({ label, tone = "muted" }: DividerRowProps) {
	return (
		<div className={`divider-row ${tone}`}>
			<span className="divider-line" />
			<span className="divider-text">{label}</span>
			<span className="divider-line" />
		</div>
	)
}
