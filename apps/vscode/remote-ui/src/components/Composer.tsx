import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { AskActionPlan } from "../lib/conversation"
import { formatFileSize, type UploadedFile } from "../lib/uploads"

interface ComposerProps {
	plan: AskActionPlan | null
	busy: boolean
	hasActiveTask: boolean
	running: boolean
	mode?: "plan" | "act"
	model?: string
	autoApprove: boolean
	/** Working directory name of the task, shown as a footer chip. */
	project?: string
	/** True while the socket is down and the app is retrying. */
	reconnecting?: boolean
	/** True while a foreground terminal command is running: the agent can be told to proceed with its partial output. */
	foregroundCommandRunning?: boolean
	onToggleMode: () => void
	onStop: () => void
	/** Detaches the running foreground command and lets the agent continue (webview: "Proceed while running"). */
	onProceedWhileRunning?: () => void
	/** Uploads one picked/dropped file to the host; rejects with a readable message. */
	onUploadFile: (file: File) => Promise<UploadedFile>
	onSubmitText: (text: string, attachments: UploadedFile[]) => void
	onRespond: (responseType: "yesButtonClicked" | "noButtonClicked", text?: string, attachments?: UploadedFile[]) => void
}

const MAX_TEXTAREA_HEIGHT = 168

export function Composer({
	plan,
	busy,
	hasActiveTask,
	running,
	mode,
	model,
	autoApprove,
	project,
	reconnecting,
	foregroundCommandRunning,
	onToggleMode,
	onStop,
	onProceedWhileRunning,
	onUploadFile,
	onSubmitText,
	onRespond,
}: ComposerProps) {
	const [text, setText] = useState("")
	const [attachments, setAttachments] = useState<UploadedFile[]>([])
	const [uploading, setUploading] = useState(0)
	const [uploadError, setUploadError] = useState<string | null>(null)
	const [dragging, setDragging] = useState(false)
	const textareaRef = useRef<HTMLTextAreaElement | null>(null)
	const fileInputRef = useRef<HTMLInputElement | null>(null)
	// Touch keyboards send Enter as newline; desktop Enter sends the message.
	const coarsePointer = useMemo(
		() =>
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(pointer: coarse)").matches,
		[],
	)
	const showsText = !plan || plan.kind === "text" || plan.kind === "resume"
	const isUploading = uploading > 0
	const canSend = !busy && !isUploading && (text.trim().length > 0 || attachments.length > 0)

	useEffect(() => {
		const element = textareaRef.current
		if (!element) {
			return
		}
		// Measure on the next frame instead of synchronously in the effect: reading
		// `scrollHeight` forces a layout of the whole shell (long transcript
		// included) and doing that on every keystroke is what made typing feel
		// laggy on iOS. One measurement per frame is enough.
		const frame = requestAnimationFrame(() => {
			element.style.height = "auto"
			element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
		})
		return () => cancelAnimationFrame(frame)
	}, [text, showsText])

	const addFiles = useCallback(
		async (files: File[]) => {
			if (files.length === 0) {
				return
			}
			setUploadError(null)
			setUploading((count) => count + files.length)
			// Upload in parallel; a failure keeps the files that did land and shows why.
			const results = await Promise.allSettled(files.map((file) => onUploadFile(file)))
			setUploading((count) => Math.max(0, count - files.length))
			const uploaded = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
			const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
			if (uploaded.length > 0) {
				setAttachments((current) => [...current, ...uploaded])
			}
			if (failed) {
				setUploadError(failed.reason instanceof Error ? failed.reason.message : String(failed.reason))
			}
		},
		[onUploadFile],
	)

	const removeAttachment = useCallback((id: string) => {
		setAttachments((current) => current.filter((file) => file.id !== id))
	}, [])

	const placeholder = plan
		? plan.kind === "text"
			? "Type your reply…"
			: plan.kind === "resume"
				? "Type a message to continue the task…"
				: "Add an optional note, or use the buttons above…"
		: hasActiveTask
			? running
				? "Send a message to guide the answer in progress…"
				: "Send another message to continue this task…"
			: "Describe the task you want Clemlab Code to do…"

	const submit = () => {
		const trimmed = text.trim()
		if ((!trimmed && attachments.length === 0) || busy || isUploading) {
			return
		}
		onSubmitText(trimmed, attachments)
		setText("")
		setAttachments([])
	}

	const answer = (responseType: "yesButtonClicked" | "noButtonClicked") => {
		const note = text.trim()
		onRespond(responseType, note || undefined, attachments)
		setText("")
		setAttachments([])
	}

	return (
		<div
			className={`composer${dragging ? " dragging" : ""}`}
			onDragLeave={(event) => {
				if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
					return
				}
				setDragging(false)
			}}
			onDragOver={(event) => {
				if (!event.dataTransfer?.types?.includes("Files")) {
					return
				}
				event.preventDefault()
				setDragging(true)
			}}
			onDrop={(event) => {
				const files = Array.from(event.dataTransfer?.files ?? [])
				if (files.length === 0) {
					return
				}
				event.preventDefault()
				setDragging(false)
				void addFiles(files)
			}}>
			{plan && plan.kind === "resume" ? (
				// A stopped task is resumable by typing: the composer stays, and sending
				// a message continues the conversation with it (the local webview's
				// paused row). The Resume button continues with no new instructions.
				<div className="paused-bar" role="status">
					<span className="paused-bar-label">
						<span className="paused-bar-hint">Paused</span> — type below to continue
					</span>
					<button
						className="foot-btn proceed"
						disabled={busy}
						onClick={() => answer("yesButtonClicked")}
						title="Continue the interrupted turn"
						type="button">
						Resume
					</button>
				</div>
			) : plan && plan.kind !== "text" ? (
				<div className="ask-bar">
					<span className="ask-bar-label">Waiting for your approval</span>
					<div className="ask-bar-actions">
						<button className="danger" disabled={busy} onClick={() => answer("noButtonClicked")} type="button">
							{plan.noLabel ?? "No"}
						</button>
						<button className="primary" disabled={busy} onClick={() => answer("yesButtonClicked")} type="button">
							{plan.yesLabel ?? "Yes"}
						</button>
					</div>
				</div>
			) : null}

			{attachments.length > 0 || isUploading || uploadError ? (
				<div className="attachment-bar">
					{attachments.map((file) => (
						<span className="attachment-chip" key={file.id} title={file.path}>
							{file.kind === "image" && file.dataUrl ? (
								<img alt="" className="attachment-thumb" src={file.dataUrl} />
							) : (
								<span className="attachment-icon">▤</span>
							)}
							<span className="attachment-name ellipsis">{file.name}</span>
							<span className="attachment-size mono">{formatFileSize(file.size)}</span>
							<button
								aria-label={`Remove ${file.name}`}
								className="attachment-remove"
								onClick={() => removeAttachment(file.id)}
								type="button">
								×
							</button>
						</span>
					))}
					{isUploading ? (
						<span className="attachment-chip uploading">
							<span className="spinner tiny" />
							<span className="attachment-name">Uploading…</span>
						</span>
					) : null}
					{uploadError ? <span className="attachment-error">{uploadError}</span> : null}
				</div>
			) : null}

			<div className="composer-box">
				<textarea
					onChange={(event) => setText(event.target.value)}
					onKeyDown={(event) => {
						if (!showsText || event.key !== "Enter") {
							return
						}
						const sends = event.metaKey || event.ctrlKey || (!event.shiftKey && !coarsePointer)
						if (sends) {
							event.preventDefault()
							submit()
						}
					}}
					onPaste={(event) => {
						const files = Array.from(event.clipboardData?.files ?? [])
						if (files.length > 0) {
							event.preventDefault()
							void addFiles(files)
						}
					}}
					placeholder={placeholder}
					ref={textareaRef}
					rows={1}
					value={text}
				/>
				<div className="composer-foot">
					<div className="composer-tools">
						<button
							aria-label="Attach files"
							className="icon-btn attach-btn"
							disabled={busy}
							onClick={() => fileInputRef.current?.click()}
							title="Attach files"
							type="button">
							+
						</button>
						<input
							className="attach-input"
							multiple
							onChange={(event) => {
								const files = Array.from(event.target.files ?? [])
								event.target.value = ""
								void addFiles(files)
							}}
							ref={fileInputRef}
							type="file"
						/>
						<button
							className={`foot-btn ${mode === "plan" ? "plan" : "act"}`}
							disabled={busy}
							onClick={onToggleMode}
							title="Toggle Plan/Act mode"
							type="button">
							{mode === "plan" ? "Plan" : "Act"}
						</button>
						{project ? (
							<span className="meta-chip optional" title={project}>
								{project}
							</span>
						) : null}
						<span className="meta-chip" title="Remote Control">
							<span className={`meta-dot${reconnecting ? " offline" : ""}`} />
							Remote
						</span>
						<span className={`meta-chip optional ${autoApprove ? "auto" : "manual"}`} title="Auto-approval">
							{autoApprove ? "Auto" : "Manual"}
						</span>
						{model ? <span className="meta-model">{model}</span> : null}
					</div>
					<div className="composer-actions">
						{foregroundCommandRunning && onProceedWhileRunning ? (
							<button
								className="foot-btn proceed"
								disabled={busy}
								onClick={onProceedWhileRunning}
								title="Let the agent continue with the command's output so far; the command keeps running in the terminal"
								type="button">
								Proceed while running
							</button>
						) : null}
						{running ? (
							<button
								aria-label="Stop the task"
								className="stop-btn"
								disabled={busy}
								onClick={onStop}
								title="Stop the task"
								type="button">
								■
							</button>
						) : null}
						{showsText && (!running || canSend) ? (
							// One slot, like the local composer: while the agent works the round
							// button is Stop, and Send only joins it when there is something to
							// send — a touch keyboard has no Enter-to-send, so a follow-up typed
							// mid-turn needs a button of its own.
							<button
								aria-label={plan ? "Reply" : "Send"}
								className="send-btn"
								disabled={!canSend}
								onClick={submit}
								title={plan ? "Reply" : "Send"}
								type="button">
								↑
							</button>
						) : null}
					</div>
				</div>
			</div>
		</div>
	)
}
