import { useEffect, useState } from "react"
import {
	formatCost,
	formatDuration,
	formatTokens,
	isAgentRunning,
	type SubagentRunDetail,
	type SubagentRunSummary,
} from "../lib/conversation"
import type { RemoteClient } from "../lib/remote-client"

interface AgentMapProps {
	runs: SubagentRunSummary[]
	client: RemoteClient
	onClose: () => void
}

function truncate(text: string, max: number): string {
	const single = text.replace(/\s+/g, " ").trim()
	return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

function StatusMark({ status }: { status: SubagentRunSummary["status"] }) {
	if (isAgentRunning(status)) {
		return <span className="spinner tiny" />
	}
	const glyph = status === "completed" ? "✓" : status === "failed" ? "✕" : "○"
	return <span className={`glyph status-${status}`}>{glyph}</span>
}

function RunCard({ run, onSelect }: { run: SubagentRunSummary; onSelect: (id: string) => void }) {
	const tokens = (run.inputTokens ?? 0) + (run.outputTokens ?? 0)
	const duration = formatDuration((run.endedAt ?? Date.now()) - run.startedAt)
	const metrics: string[] = [duration]
	if (run.iterations) {
		metrics.push(`${run.iterations} iter`)
	}
	if (run.toolCalls) {
		metrics.push(`${run.toolCalls} tools`)
	}
	if (tokens > 0) {
		metrics.push(`${formatTokens(tokens)} tok`)
	}
	if (run.cost) {
		metrics.push(formatCost(run.cost))
	}
	return (
		<button className={`agent-card status-${run.status}`} onClick={() => onSelect(run.id)} type="button">
			<div className="agent-card-head">
				<StatusMark status={run.status} />
				<span className="agent-name">{run.name || run.toolName}</span>
				{run.modelId ? <span className="muted small mono">{run.modelId}</span> : null}
				<span className="muted small push">{metrics.join(" · ")}</span>
			</div>
			<div className="agent-prompt">{truncate(run.prompt, 220)}</div>
			{run.latestToolCall && isAgentRunning(run.status) ? (
				<div className="muted small mono">Latest: {run.latestToolCall}</div>
			) : null}
			{run.error ? <div className="error small">{truncate(run.error, 240)}</div> : null}
			{!run.error && run.resultPreview ? <div className="agent-result">{truncate(run.resultPreview, 200)}</div> : null}
		</button>
	)
}

function RunDetailView({ client, run }: { client: RemoteClient; run: SubagentRunSummary }) {
	const [detail, setDetail] = useState<SubagentRunDetail | null>(null)
	const [error, setError] = useState<string | null>(null)
	const [loading, setLoading] = useState(false)
	// Transcript-derived runs have synthetic ids and no host-side detail.
	const synthetic = run.id.startsWith("batch-")

	useEffect(() => {
		if (synthetic) {
			return
		}
		let cancelled = false
		setLoading(true)
		setError(null)
		client
			.request("cline.StateService", "getSubagentRun", { runId: run.id })
			.then((response) => {
				if (!cancelled) {
					setDetail((response?.run ?? response ?? null) as SubagentRunDetail | null)
				}
			})
			.catch((err) => {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : String(err))
				}
			})
			.finally(() => {
				if (!cancelled) {
					setLoading(false)
				}
			})
		return () => {
			cancelled = true
		}
	}, [client, run.id, synthetic])

	return (
		<div className="agent-detail">
			<div className="agent-detail-head">
				<StatusMark status={run.status} />
				<span className="agent-name">{run.name || run.toolName}</span>
				{run.modelId ? <span className="muted small mono">{run.modelId}</span> : null}
			</div>
			<div className="agent-prompt full">{run.prompt}</div>
			{loading ? (
				<div className="muted small">
					<span className="spinner tiny inline" /> Loading transcript…
				</div>
			) : null}
			{synthetic ? <div className="muted small">Per-subagent transcript is not available from this host.</div> : null}
			{error ? <div className="error small">Could not load the run: {error}</div> : null}
			{detail?.blocks?.map((block, index) =>
				block.kind === "stage" ? (
					<div className="agent-stage" key={index}>
						{block.text}
					</div>
				) : (
					<div className={`agent-block ${block.kind}`} key={index}>
						<div className="muted small">{block.kind === "reasoning" ? "Thinking" : "Text"}</div>
						<div className="agent-block-text">{block.text}</div>
					</div>
				),
			)}
			{detail?.toolCallDetails && detail.toolCallDetails.length > 0 ? (
				<div className="agent-tools">
					{detail.toolCallDetails.map((tool) => (
						<div className="agent-tool" key={tool.id}>
							<div className="agent-tool-head">
								<span className="mono">{tool.name}</span>
								{tool.durationMs ? <span className="muted small">{formatDuration(tool.durationMs)}</span> : null}
							</div>
							{tool.inputSummary ? (
								<div className="muted small mono">{truncate(tool.inputSummary, 300)}</div>
							) : null}
							{tool.error ? <div className="error small">{truncate(tool.error, 300)}</div> : null}
							{tool.outputSummary ? (
								<div className="agent-tool-output">{truncate(tool.outputSummary, 600)}</div>
							) : null}
						</div>
					))}
				</div>
			) : null}
			{detail?.error || run.error ? <div className="error small">{detail?.error ?? run.error}</div> : null}
			{detail?.result || run.resultPreview ? (
				<div className="agent-block result">
					<div className="muted small">Result</div>
					<div className="agent-block-text">{detail?.result ?? run.resultPreview}</div>
				</div>
			) : null}
		</div>
	)
}

export function AgentMap({ runs, client, onClose }: AgentMapProps) {
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const selected = runs.find((run) => run.id === selectedId) ?? null
	const running = runs.filter((run) => isAgentRunning(run.status)).length

	return (
		<div className="sheet-backdrop" onClick={onClose}>
			<div className="sheet" onClick={(event) => event.stopPropagation()}>
				<div className="sheet-head">
					{selected ? (
						<button className="link" onClick={() => setSelectedId(null)} type="button">
							‹ All agents
						</button>
					) : (
						<div className="sheet-title">
							Agent map
							{runs.length > 0 ? (
								<span className="muted small">
									{" "}
									· {runs.length} run{runs.length === 1 ? "" : "s"}
									{running > 0 ? ` · ${running} running` : ""}
								</span>
							) : null}
						</div>
					)}
					<button className="ghost push" onClick={onClose} type="button">
						Close
					</button>
				</div>
				<div className="sheet-body">
					{selected ? (
						<RunDetailView client={client} run={selected} />
					) : runs.length === 0 ? (
						<p className="muted small">No subagents have run in this task yet.</p>
					) : (
						<div className="agent-list">
							{runs.map((run) => (
								<RunCard key={run.id} onSelect={setSelectedId} run={run} />
							))}
						</div>
					)}
				</div>
			</div>
		</div>
	)
}
