import { EmptyRequest } from "@shared/proto/cline/common"
import { GitCompareIcon } from "lucide-react"
import { useEffect, useState } from "react"
import QuoteButton from "@/components/chat/QuoteButton"
import { CheckpointsServiceClient } from "@/services/grpc-client"
import { Markdown } from "./Markdown"
import { MessageMeta } from "./MessageMeta"
import { useQuoteSelection } from "./useQuoteSelection"

interface TextRowProps {
	text: string | undefined
	/** Wall-clock ms of the row's creation; absent for rows rehydrated from history. */
	createdAt?: number
	partial?: boolean
	/** Completion rows get the green badge (and the View changes affordance). */
	completion?: boolean
	/** Offer "View changes" once the host confirms the turn changed files. */
	showViewChanges?: boolean
	/** Shown under a pending question ("Waiting for your reply"). */
	pendingHint?: string
	onSetQuote?: (text: string) => void
}

/**
 * "View changes" opens the multi-file diff between the checkpoint taken when
 * the turn started and the current working tree. The button stays hidden until
 * the host confirms there is something to show, so a non-git workspace (or a
 * turn that changed nothing) renders no button at all.
 */
function ViewChanges() {
	const [pending, setPending] = useState(false)
	const [hasChanges, setHasChanges] = useState<boolean | undefined>(undefined)

	useEffect(() => {
		let cancelled = false
		CheckpointsServiceClient.checkpointLatestChangesCount(EmptyRequest.create({}))
			.then((count) => {
				if (!cancelled) {
					setHasChanges((count.value ?? 0) > 0)
				}
			})
			.catch((error) => {
				console.error("Failed to check for latest changes:", error)
				if (!cancelled) {
					setHasChanges(false)
				}
			})
		return () => {
			cancelled = true
		}
	}, [])

	if (hasChanges !== true) {
		return null
	}
	return (
		<button
			className="completion-changes"
			disabled={pending}
			onClick={() => {
				setPending(true)
				CheckpointsServiceClient.checkpointViewLatestChanges(EmptyRequest.create({}))
					.catch((error) => console.error("Failed to view latest changes:", error))
					.finally(() => setPending(false))
			}}
			style={{ cursor: pending ? "wait" : "pointer" }}
			type="button">
			<GitCompareIcon className="size-3" />
			View changes
		</button>
	)
}

/** Assistant prose: markdown, the copy/clock meta line, and selection quoting. */
export function TextRow({ text, createdAt, partial, completion, showViewChanges, pendingHint, onSetQuote }: TextRowProps) {
	const body = text ?? ""
	const { contentRef, handleMouseUp, quoteState, quote } = useQuoteSelection(onSetQuote)
	return (
		<div className={`row text-row${completion ? " completion" : ""}`}>
			{completion ? <div className="completion-badge">Task completed</div> : null}
			<div onMouseUp={handleMouseUp} ref={contentRef}>
				<Markdown text={body} />
				{quoteState.visible ? <QuoteButton left={quoteState.left} onClick={quote} top={quoteState.top} /> : null}
			</div>
			{partial ? null : <MessageMeta createdAt={createdAt} text={body} />}
			{completion && showViewChanges && !partial ? <ViewChanges /> : null}
			{pendingHint ? <div className="pending-hint">{pendingHint}</div> : null}
		</div>
	)
}
