import { useState } from "react"
import type { ActionGroup } from "./grouping"
import { StepRow } from "./StepRow"

interface ActionGroupRowProps {
	group: ActionGroup
}

/**
 * Collapsed run of commands / tool calls: "Ran 5 commands ›", expandable in
 * place. Expanding renders the individual step rows unchanged.
 */
export function ActionGroupRow({ group }: ActionGroupRowProps) {
	const [open, setOpen] = useState(false)
	const summary = group._summary
	const diff = summary.adds + summary.removes > 0
	return (
		<div className={`action-group${open ? " open" : ""}${summary.running ? " running" : ""}`}>
			<button aria-expanded={open} className="group-head" onClick={() => setOpen((value) => !value)} type="button">
				<span className="group-label">
					{summary.running && summary.liveCommand ? `Running ${summary.liveCommand}` : summary.label}
				</span>
				{diff ? (
					<span className="group-diff mono">
						{summary.adds > 0 ? <span className="plus">+{summary.adds}</span> : null}
						{summary.removes > 0 ? <span className="minus">−{summary.removes}</span> : null}
					</span>
				) : null}
				<span className="group-chevron">{open ? "⌄" : "›"}</span>
			</button>
			{open ? (
				<div className="group-body">
					{group.map((row) => (
						<StepRow key={row.ts} message={row} />
					))}
				</div>
			) : null}
		</div>
	)
}
