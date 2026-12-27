import type { ClineMessage } from "@shared/ExtensionMessage"
import { EmptyRequest } from "@shared/proto/cline/common"
import { AskResponseRequest } from "@shared/proto/cline/task"
import type React from "react"
import { useMemo } from "react"
import BrowserSessionRow from "@/components/chat/BrowserSessionRow"
import { isPendingAsk } from "@/components/chat/chat-view/shared/buttonConfig"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"
import { ActionGroupRow } from "../../rows/ActionGroupRow"
import type { RowActions } from "../../rows/actions"
import { isActionGroup } from "../../rows/grouping"
import { StepRow } from "../../rows/StepRow"
import type { MessageHandlers } from "../../types/chatTypes"
import { canRestoreWorkspaceFromMessage, isToolGroup } from "../../utils/messageUtils"
import { ToolGroupRenderer } from "./ToolGroupRenderer"

interface MessageRendererProps {
	index: number
	messageOrGroup: ClineMessage | ClineMessage[]
	groupedMessages: (ClineMessage | ClineMessage[])[]
	modifiedMessages: ClineMessage[]
	/** Row `ts` → what the assistant said or thought before it (see `narrationMap`). */
	narrationByTs: Map<number, string>
	expandedRows: Record<number, boolean>
	onToggleExpand: (ts: number, options?: { preserveAutoScroll?: boolean }) => void
	onHeightChange: (isTaller: boolean) => void
	onLastRowContentChange: () => void
	onSetQuote: (quote: string | null) => void
	inputValue: string
	messageHandlers: MessageHandlers
	footerActive: boolean
}

/**
 * Renders one transcript item in the paired remote UI's design: a collapsed
 * action run, a browser session, or one compact row. Everything else the old
 * ChatRow rendered (prose, the user bubble, reasoning, errors, asks, dividers)
 * is now a row too.
 */
const MessageRenderer: React.FC<MessageRendererProps> = ({
	index,
	messageOrGroup,
	groupedMessages,
	modifiedMessages,
	narrationByTs,
	expandedRows,
	onToggleExpand,
	onHeightChange,
	onLastRowContentChange,
	onSetQuote,
	inputValue,
	messageHandlers,
	footerActive,
}) => {
	const { enableCheckpointsSetting, foregroundCommandRunning, turnState } = useExtensionState()

	const isLastMessage = useMemo(() => index === groupedMessages?.length - 1, [groupedMessages, index])

	// Tool group (low-stakes tools grouped together by the legacy pipeline)
	const isLastToolGroup = useMemo(() => {
		if (!isToolGroup(messageOrGroup)) {
			return false
		}
		for (let i = groupedMessages.length - 1; i >= 0; i--) {
			if (isToolGroup(groupedMessages[i])) {
				return i === index
			}
		}
		return false
	}, [messageOrGroup, groupedMessages, index])

	// Stable identity: StepRow is memoized on its props, and a fresh actions
	// object on every streamed partial would re-parse the markdown of every row.
	const actions = useMemo<RowActions>(
		() => ({
			onSetQuote: (quote) => onSetQuote(quote),
			onReply: (text) => {
				const suffix = inputValue?.trim() ? `: ${inputValue.trim()}` : ""
				void TaskServiceClient.askResponse(
					AskResponseRequest.create({ responseType: "messageResponse", text: text + suffix, images: [] }),
				).catch((error) => console.error("Error sending option response:", error))
			},
			// "Run in background" on the running command row: detach the
			// foreground command so the agent continues with the partial output
			// while the command keeps running in its terminal. Only offered while
			// such a command is actually awaited.
			onProceedWhileRunning: foregroundCommandRunning
				? () => {
						void TaskServiceClient.proceedWhileRunningCommand(EmptyRequest.create({})).catch((error) =>
							console.error("Failed to proceed while running:", error),
						)
					}
				: undefined,
		}),
		[onSetQuote, inputValue, foregroundCommandRunning],
	)

	// Browser session group
	if (Array.isArray(messageOrGroup) && !isActionGroup(messageOrGroup)) {
		if (isToolGroup(messageOrGroup)) {
			return <ToolGroupRenderer allMessages={modifiedMessages} isLastGroup={isLastToolGroup} messages={messageOrGroup} />
		}
		return (
			<BrowserSessionRow
				expandedRows={expandedRows}
				isLast={isLastMessage}
				key={messageOrGroup[0]?.ts}
				lastModifiedMessage={modifiedMessages.at(-1)}
				messages={messageOrGroup}
				onHeightChange={onHeightChange}
				onSetQuote={onSetQuote}
				onToggleExpand={onToggleExpand}
			/>
		)
	}

	if (isActionGroup(messageOrGroup)) {
		return (
			<div className="cline-rows px-3.5" data-message-ts={messageOrGroup[0]?.ts}>
				<ActionGroupRow group={messageOrGroup} />
			</div>
		)
	}

	const message = messageOrGroup as ClineMessage
	// The ask the extension is blocked on: its row offers the controls (option
	// buttons, Approve/Reject, Resume…). Computed here because this is the only
	// place that has the whole transcript and the authoritative turn state.
	const pending = isPendingAsk(message, turnState, isLastMessage, modifiedMessages.at(-1))

	return (
		<div className="cline-rows px-3.5" data-message-ts={message.ts}>
			<StepRow
				actions={actions}
				canRestoreWorkspace={enableCheckpointsSetting && canRestoreWorkspaceFromMessage(modifiedMessages, message.ts)}
				isLast={isLastMessage}
				message={message}
				narration={narrationByTs.get(message.ts)}
				pending={pending}
				showViewChanges={isLastMessage && message.partial !== true && enableCheckpointsSetting}
			/>
		</div>
	)
}

/**
 * Factory function to create the itemContent callback for Virtuoso.
 * This encapsulates the rendering logic while maintaining performance.
 */
export const createMessageRenderer = (
	groupedMessages: (ClineMessage | ClineMessage[])[],
	modifiedMessages: ClineMessage[],
	narrationByTs: Map<number, string>,
	expandedRows: Record<number, boolean>,
	onToggleExpand: (ts: number, options?: { preserveAutoScroll?: boolean }) => void,
	onHeightChange: (isTaller: boolean) => void,
	onLastRowContentChange: () => void,
	onSetQuote: (quote: string | null) => void,
	inputValue: string,
	messageHandlers: MessageHandlers,
	footerActive: boolean,
) => {
	return (index: number, messageOrGroup: ClineMessage | ClineMessage[]) => (
		<MessageRenderer
			expandedRows={expandedRows}
			footerActive={footerActive}
			groupedMessages={groupedMessages}
			index={index}
			inputValue={inputValue}
			messageHandlers={messageHandlers}
			messageOrGroup={messageOrGroup}
			modifiedMessages={modifiedMessages}
			narrationByTs={narrationByTs}
			onHeightChange={onHeightChange}
			onLastRowContentChange={onLastRowContentChange}
			onSetQuote={onSetQuote}
			onToggleExpand={onToggleExpand}
		/>
	)
}
