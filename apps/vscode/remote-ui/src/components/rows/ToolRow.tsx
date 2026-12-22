import { useState } from "react"
import { type ClineSayTool, parseDiff } from "../../lib/conversation"
import type { RowActions } from "./actions"
import { DiffView, diffSummaryText } from "./DiffView"

interface ToolRowProps {
	tool: ClineSayTool
	partial?: boolean
	/** True when this row is the ask the extension is blocked on. */
	pending?: boolean
	actions: RowActions
}

const TOOL_LABELS: Record<string, string> = {
	editedExistingFile: "Edit",
	newFileCreated: "Create",
	fileDeleted: "Delete",
	readFile: "Read",
	listFilesTopLevel: "List",
	listFilesRecursive: "List all",
	listCodeDefinitionNames: "Outline",
	searchFiles: "Search",
	webFetch: "Fetch",
	webSearch: "Web search",
	summarizeTask: "Summarize",
	useSkill: "Skill",
}

function splitPath(path: string): { dir: string; base: string } {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	if (index === -1) {
		return { dir: "", base: path }
	}
	return { dir: path.slice(0, index + 1), base: path.slice(index + 1) }
}

function detailFor(tool: ClineSayTool): string {
	if (tool.tool === "searchFiles") {
		return [tool.regex, tool.filePattern ? `in ${tool.filePattern}` : ""].filter(Boolean).join(" ")
	}
	return tool.path ?? ""
}

export function ToolRow({ tool, partial, pending, actions }: ToolRowProps) {
	const diffLines = parseDiff(tool.diff)
	const [open, setOpen] = useState(false)
	const hasDetails = diffLines.length > 0 || Boolean(tool.content)
	const label = TOOL_LABELS[tool.tool] ?? tool.tool
	const detail = detailFor(tool)
	const { dir, base } = splitPath(detail)
	const range =
		typeof tool.readLineStart === "number"
			? `L${tool.readLineStart}${typeof tool.readLineEnd === "number" ? `–${tool.readLineEnd}` : ""}`
			: ""
	const stats = diffLines.length > 0 ? diffSummaryText(diffLines) : ""

	return (
		<div className={`row tool-row${pending ? " pending" : ""}`}>
			<button
				aria-expanded={hasDetails ? open : undefined}
				className="row-head"
				disabled={!hasDetails}
				onClick={() => setOpen((value) => !value)}
				type="button">
				<span className="row-verb">{label}</span>
				{detail ? (
					<span className="row-detail mono">
						<span className="muted">{dir}</span>
						{base}
					</span>
				) : null}
				{range ? <span className="row-stats mono">{range}</span> : null}
				{stats ? <span className="row-stats mono">{stats}</span> : null}
				{partial ? <span className="spinner tiny" /> : null}
				{hasDetails ? <span className="row-chevron">{open ? "⌄" : "›"}</span> : null}
			</button>
			{open && diffLines.length > 0 ? <DiffView lines={diffLines} /> : null}
			{open && diffLines.length === 0 && tool.content ? <pre className="code">{tool.content}</pre> : null}
			{pending ? (
				<div className="row-actions">
					<button
						className="primary"
						disabled={actions.busy}
						onClick={() => actions.onRespond("yesButtonClicked")}
						type="button">
						Approve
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
