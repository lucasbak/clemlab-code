import { useState } from "react"
import type { AskActionPlan } from "../lib/conversation"

interface ComposerProps {
	plan: AskActionPlan | null
	busy: boolean
	hasActiveTask: boolean
	onSubmitText: (text: string) => void
	onRespond: (responseType: "yesButtonClicked" | "noButtonClicked") => void
}

export function Composer({ plan, busy, hasActiveTask, onSubmitText, onRespond }: ComposerProps) {
	const [text, setText] = useState("")
	const showsText = !plan || plan.kind === "text"

	const placeholder = plan
		? plan.kind === "text"
			? "Type your reply…"
			: "Add an optional note, or use the buttons above…"
		: hasActiveTask
			? "Queue a follow-up message…"
			: "Describe the task you want Clemlab Code to do…"

	const submit = () => {
		const trimmed = text.trim()
		if (!trimmed || busy) {
			return
		}
		onSubmitText(trimmed)
		setText("")
	}

	return (
		<div className="composer">
			{plan && plan.kind === "yesno" ? (
				<div className="row">
					<button className="primary" disabled={busy} onClick={() => onRespond("yesButtonClicked")} type="button">
						{plan.yesLabel ?? "Yes"}
					</button>
					<button className="danger" disabled={busy} onClick={() => onRespond("noButtonClicked")} type="button">
						{plan.noLabel ?? "No"}
					</button>
				</div>
			) : null}

			{plan && plan.kind === "resume" ? (
				<div className="row">
					<button className="primary" disabled={busy} onClick={() => onRespond("yesButtonClicked")} type="button">
						{plan.yesLabel ?? "Resume"}
					</button>
					<button className="danger" disabled={busy} onClick={() => onRespond("noButtonClicked")} type="button">
						Cancel
					</button>
				</div>
			) : null}

			{showsText ? (
				<>
					<textarea
						onChange={(event) => setText(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
								event.preventDefault()
								submit()
							}
						}}
						placeholder={placeholder}
						value={text}
					/>
					<div className="row">
						<button className="primary" disabled={busy || !text.trim()} onClick={submit} type="button">
							{plan ? "Reply" : "Send"}
						</button>
					</div>
				</>
			) : (
				<textarea onChange={(event) => setText(event.target.value)} placeholder={placeholder} rows={1} value={text} />
			)}
		</div>
	)
}
