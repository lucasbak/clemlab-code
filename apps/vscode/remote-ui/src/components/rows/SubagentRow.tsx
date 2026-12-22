import { useState } from "react"
import {
	type ClineSaySubagentStatus,
	formatCost,
	formatTokens,
	type SubagentStatus,
	type SubagentStatusItem,
} from "../../lib/conversation"
import type { RowActions } from "./actions"

function StatusGlyph({ status }: { status: SubagentStatus }) {
	if (status === "running") {
		return <span className="spinner tiny" />
	}
	const glyph = status === "completed" ? "✓" : status === "failed" ? "✕" : "○"
	return <span className={`glyph status-${status}`}>{glyph}</span>
}

function truncate(text: string, max: number): string {
	const single = text.replace(/\s+/g, " ").trim()
	return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

export function SubagentPromptsRow({ prompts, pending, actions }: { prompts: string[]; pending?: boolean; actions: RowActions }) {
	return (
		<div className={`row subagent-row${pending ? " pending" : ""}`}>
			<div className="row-head static">
				<span className="row-verb">
					{prompts.length === 1 ? "Launch subagent" : `Launch ${prompts.length} subagents`}
				</span>
				{pending ? <span className="row-stats">waiting</span> : null}
				{actions.onOpenAgents ? (
					<button className="link push" onClick={actions.onOpenAgents} type="button">
						Agent map
					</button>
				) : null}
			</div>
			{prompts.length > 0 ? (
				<ol className="subagent-prompts">
					{prompts.map((prompt, index) => (
						<li key={index}>{truncate(prompt, 160)}</li>
					))}
				</ol>
			) : null}
			{pending ? (
				<div className="row-actions">
					<button
						className="primary"
						disabled={actions.busy}
						onClick={() => actions.onRespond("yesButtonClicked")}
						type="button">
						Run subagents
					</button>
					<button
						className="danger"
						disabled={actions.busy}
						onClick={() => actions.onRespond("noButtonClicked")}
						type="button">
						Reject
					</button>
				</div>
			) : null}
		</div>
	)
}

function ItemDetails({ item }: { item: SubagentStatusItem }) {
	return (
		<div className="subagent-item-detail">
			{item.latestToolCall ? <div className="muted small mono">Latest: {item.latestToolCall}</div> : null}
			{item.error ? <div className="error small">{truncate(item.error, 400)}</div> : null}
			{item.result ? <div className="subagent-result">{truncate(item.result, 600)}</div> : null}
		</div>
	)
}

export function SubagentStatusRow({ status, actions }: { status: ClineSaySubagentStatus; actions: RowActions }) {
	const [open, setOpen] = useState(false)
	const active = status.status === "running"
	const tokens = status.inputTokens + status.outputTokens
	const summary = `${status.completed}/${status.total} done`
	const extra: string[] = []
	if (status.failures > 0) {
		extra.push(`${status.failures} failed`)
	}
	if (status.toolCalls > 0) {
		extra.push(`${status.toolCalls} tools`)
	}
	if (tokens > 0) {
		extra.push(`${formatTokens(tokens)} tok`)
	}

	return (
		<div className="row subagent-row">
			<button aria-expanded={open} className="row-head" onClick={() => setOpen((value) => !value)} type="button">
				<span className="row-verb">{active ? "Subagents running" : "Subagents"}</span>
				<span className="row-detail">{summary}</span>
				{extra.length > 0 ? <span className="row-stats">{extra.join(" · ")}</span> : null}
				{active ? (
					<span className="spinner tiny" />
				) : (
					<StatusGlyph status={status.status === "failed" ? "failed" : "completed"} />
				)}
				<span className="row-chevron">{open ? "⌄" : "›"}</span>
			</button>
			{open ? (
				<div className="subagent-items">
					{status.items.map((item) => (
						<div className="subagent-item" key={item.index}>
							<div className="subagent-item-head">
								<StatusGlyph status={item.status} />
								<span className="subagent-index">#{item.index}</span>
								<span className="subagent-prompt">{truncate(item.prompt, 120)}</span>
								<span className="muted small mono">
									{item.toolCalls} tools · {formatTokens(item.inputTokens + item.outputTokens)} tok
									{item.totalCost > 0 ? ` · ${formatCost(item.totalCost)}` : ""}
								</span>
							</div>
							<ItemDetails item={item} />
						</div>
					))}
					{actions.onOpenAgents ? (
						<button className="link" onClick={actions.onOpenAgents} type="button">
							Open agent map
						</button>
					) : null}
				</div>
			) : null}
		</div>
	)
}

export function SubagentUsageRow({ usage }: { usage: { tokensIn: number; tokensOut: number; cost?: number } }) {
	return (
		<div className="divider-row">
			<span className="divider-line" />
			<span className="divider-text">
				Subagents · {formatTokens(usage.tokensIn + usage.tokensOut)} tokens
				{usage.cost ? ` · ${formatCost(usage.cost)}` : ""}
			</span>
			<span className="divider-line" />
		</div>
	)
}
