import type { ClineMessage } from "@shared/ExtensionMessage"
import { Int64Request } from "@shared/proto/cline/common"
import { EditMessageAndRegenerateRequest } from "@shared/proto/cline/task"
import { useEffect, useState } from "react"
import Thumbnails from "@/components/common/Thumbnails"
import { CheckpointsServiceClient, TaskServiceClient } from "@/services/grpc-client"
import { formatClockTime } from "./conversation"
import { Markdown } from "./Markdown"

interface UserRowProps {
	message: ClineMessage
	/** Timestamp used for edit-and-regenerate; without it the bubble is read-only. */
	messageTs?: number
	/** True when a workspace checkpoint exists for this message (Reset Code). */
	canRestoreWorkspace?: boolean
}

/** A prompt longer than this starts collapsed behind a chevron in the bubble. */
const COLLAPSE_LINES = 8
const COLLAPSE_CHARS = 600

function baseName(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

/** Images and files attached to a prompt, under the bubble text. */
function Attachments({ images, files }: { images?: string[]; files?: string[] }) {
	const hasImages = (images?.length ?? 0) > 0
	const hasFiles = (files?.length ?? 0) > 0
	if (!hasImages && !hasFiles) {
		return null
	}
	return (
		<div className="user-attachments">
			{images?.map((src, index) => (
				<img
					alt={`Attachment ${index + 1}`}
					className="user-attachment-image"
					key={`${src.slice(-24)}-${index}`}
					src={src}
				/>
			))}
			{files?.map((path) => (
				<span className="attachment-chip static" key={path} title={path}>
					<span className="attachment-icon">▤</span>
					<span className="attachment-name ellipsis">{baseName(path)}</span>
				</span>
			))}
		</div>
	)
}

/**
 * The user's prompt: a right-aligned bubble with the clock time under it. Long
 * prompts start collapsed; clicking the bubble (or the pencil) opens the inline
 * editor that rewinds the conversation and regenerates from this message.
 */
export function UserRow({ message, messageTs, canRestoreWorkspace }: UserRowProps) {
	const text = message.text ?? ""
	const collapsible = text.length > COLLAPSE_CHARS || text.split("\n").length > COLLAPSE_LINES
	const [open, setOpen] = useState(!collapsible)
	const collapsed = collapsible && !open
	const time = formatClockTime(message.createdAt)

	const [editing, setEditing] = useState(false)
	const [draft, setDraft] = useState(text)
	const [images, setImages] = useState(message.images ?? [])
	const [files, setFiles] = useState(message.files ?? [])
	const [saving, setSaving] = useState<"chat" | "workspace" | undefined>()
	const [error, setError] = useState<string | undefined>()
	const [checkpoint, setCheckpoint] = useState<boolean | undefined>()

	// The checkpoint is looked up when the editor opens, not pushed with every
	// state update, so the answer covers the checkpoint written for this message.
	useEffect(() => {
		setCheckpoint(undefined)
		if (!editing || !canRestoreWorkspace || messageTs === undefined) {
			return
		}
		let cancelled = false
		CheckpointsServiceClient.checkpointExistsForMessage(Int64Request.create({ value: messageTs }))
			.then(
				(result) => result.value,
				(err) => {
					console.error("Failed to look up the workspace checkpoint for this message:", err)
					return false
				},
			)
			.then((exists) => {
				if (!cancelled) {
					setCheckpoint(exists)
				}
			})
		return () => {
			cancelled = true
		}
	}, [editing, canRestoreWorkspace, messageTs])

	const startEditing = () => {
		if (messageTs === undefined) {
			return
		}
		setDraft(text)
		setImages(message.images ?? [])
		setFiles(message.files ?? [])
		setError(undefined)
		setEditing(true)
	}

	const save = async (restoreWorkspace: boolean) => {
		if (messageTs === undefined || saving || (restoreWorkspace && checkpoint !== true)) {
			return
		}
		setSaving(restoreWorkspace ? "workspace" : "chat")
		setError(undefined)
		try {
			await TaskServiceClient.editMessageAndRegenerate(
				EditMessageAndRegenerateRequest.create({
					messageTs,
					text: draft,
					images,
					files,
					restoreWorkspace,
				}),
			)
			setEditing(false)
		} catch (err) {
			console.error("Failed to edit and regenerate message:", err)
			setError(err instanceof Error ? err.message : "Failed to edit and regenerate message")
		} finally {
			setSaving(undefined)
		}
	}

	if (editing) {
		return (
			<div className="row user-row">
				<div className="user-bubble editing">
					<div
						className="user-editor"
						onKeyDown={(event) => {
							if (event.key !== "Escape" || saving) {
								return
							}
							event.preventDefault()
							event.stopPropagation()
							setEditing(false)
						}}>
						<textarea
							disabled={!!saving}
							onChange={(event) => setDraft(event.target.value)}
							rows={Math.max(3, draft.split("\n").length)}
							value={draft}
						/>
						{(images.length > 0 || files.length > 0) && (
							<Thumbnails files={files} images={images} setFiles={setFiles} setImages={setImages} />
						)}
						{error ? <div className="user-editor-error">{error}</div> : null}
						<div className="user-editor-actions">
							<button className="btn ghost" disabled={!!saving} onClick={() => setEditing(false)} type="button">
								Cancel
							</button>
							<div style={{ display: "flex", gap: 6 }}>
								<button
									className="btn"
									disabled={!!saving}
									onClick={() => save(false)}
									title="Rewind conversation, keep current code edits"
									type="button">
									{saving === "chat" ? "Running…" : "Reset chat"}
								</button>
								{canRestoreWorkspace ? (
									<button
										className="btn"
										disabled={!!saving || checkpoint !== true}
										onClick={() => save(true)}
										title={
											checkpoint === undefined
												? "Checking for a workspace checkpoint…"
												: checkpoint
													? "Rewind conversation, reset code edits"
													: "No workspace checkpoint was created for this message."
										}
										type="button">
										{saving === "workspace" ? "Restoring…" : "Reset code"}
									</button>
								) : null}
							</div>
						</div>
					</div>
				</div>
			</div>
		)
	}

	return (
		<div className="row user-row">
			<div
				className={`user-bubble${collapsible ? " has-toggle" : ""}${collapsed ? " collapsed" : ""}`}
				onClick={messageTs === undefined ? undefined : startEditing}
				onKeyDown={
					messageTs === undefined
						? undefined
						: (event) => {
								if (event.key === "Enter" || event.key === " ") {
									event.preventDefault()
									startEditing()
								}
							}
				}
				role={messageTs === undefined ? undefined : "button"}
				tabIndex={messageTs === undefined ? undefined : 0}
				title={messageTs === undefined ? undefined : "Edit and regenerate from here"}>
				<Markdown text={text} />
				<Attachments files={message.files} images={message.images} />
				{messageTs === undefined ? null : (
					<button
						aria-label="Edit and regenerate from this message"
						className="user-edit"
						onClick={(event) => {
							event.stopPropagation()
							startEditing()
						}}
						title="Edit and regenerate from here"
						type="button">
						<i className="codicon codicon-edit" />
					</button>
				)}
				{collapsible ? (
					<button
						aria-expanded={open}
						aria-label={open ? "Collapse prompt" : "Expand prompt"}
						className="user-expand"
						onClick={(event) => {
							event.stopPropagation()
							setOpen((value) => !value)
						}}
						title={open ? "Collapse" : "Expand"}
						type="button">
						{open ? "⌃" : "⌄"}
					</button>
				) : null}
			</div>
			{time ? <span className="user-time">{time}</span> : null}
		</div>
	)
}
