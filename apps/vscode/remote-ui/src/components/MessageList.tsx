import { useEffect, useRef } from "react"
import type { ClineMessage } from "../lib/conversation"

interface MessageListProps {
	messages: ClineMessage[]
}

function labelFor(message: ClineMessage): string {
	if (message.type === "ask") {
		return message.ask ? `ask: ${message.ask}` : "ask"
	}
	return message.say ?? "say"
}

function bubbleClass(message: ClineMessage): string {
	if (message.type === "ask") {
		return "bubble ask"
	}
	if (message.say === "user_feedback") {
		return "bubble user"
	}
	return "bubble"
}

export function MessageList({ messages }: MessageListProps) {
	const endRef = useRef<HTMLDivElement | null>(null)

	useEffect(() => {
		endRef.current?.scrollIntoView({ block: "end" })
	}, [messages.length, messages[messages.length - 1]?.text])

	return (
		<div className="messages">
			{messages.length === 0 ? <p className="muted small">No messages yet. Send a prompt to start a task.</p> : null}
			{messages.map((message) => (
				<div className={bubbleClass(message)} key={message.ts}>
					<div className="meta">
						{labelFor(message)}
						{message.partial ? " · streaming" : ""}
					</div>
					{message.text ? message.text : <span className="muted small">(no text)</span>}
					{message.images?.length ? <div className="muted small">{message.images.length} image(s)</div> : null}
				</div>
			))}
			<div ref={endRef} />
		</div>
	)
}
