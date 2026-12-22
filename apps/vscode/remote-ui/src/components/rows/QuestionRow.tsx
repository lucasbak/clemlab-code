import { parseAskQuestion, parsePlanModeResponse } from "../../lib/conversation"
import type { RowActions } from "./actions"
import { Markdown } from "./Markdown"

interface QuestionRowProps {
	ask: string
	text: string | undefined
	pending?: boolean
	actions: RowActions
}

/**
 * The `followup` (ask_question tool) and `plan_mode_respond` / `act_mode_respond`
 * asks carry a JSON envelope — `{ question, options, selected }` or
 * `{ response, options, selected }`. Rendering `text` as markdown (the previous
 * behaviour) showed the raw JSON blob to the user; this shows the question and
 * its option buttons, and tapping an option answers the pending ask.
 */
export function QuestionRow({ ask, text, pending, actions }: QuestionRowProps) {
	const isPlanReply = ask === "plan_mode_respond" || ask === "act_mode_respond"
	const body = isPlanReply ? parsePlanModeResponse(text) : parseAskQuestion(text)
	const content = isPlanReply ? (body as { response: string }).response : (body as { question: string }).question
	const { options, selected } = body
	// A recorded `selected` means the ask was already answered: keep the buttons
	// as a read-only record of the choice instead of letting them be tapped again.
	const answered = selected !== undefined
	const canPick = Boolean(pending) && !answered && options.length > 0

	return (
		<div className={`row question-row${pending ? " pending" : ""}`}>
			{content ? <Markdown text={content} /> : null}
			{options.length > 0 ? (
				<div className="option-list">
					{options.map((option) => {
						const isSelected = option === selected
						return (
							<button
								className={`option-btn${isSelected ? " selected" : ""}`}
								disabled={!canPick || actions.busy}
								key={option}
								onClick={() => actions.onReply?.(option)}
								type="button">
								{option}
							</button>
						)
					})}
				</div>
			) : null}
			{pending ? (
				<div className="pending-hint">
					{options.length > 0 ? "Pick an option or type a reply" : "Waiting for your reply"}
				</div>
			) : null}
		</div>
	)
}
