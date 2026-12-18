import { useCallback, useEffect, useMemo, useState } from "react"
import { type ClineMessage, type ExtensionState, findPendingAsk, mergeMessages, planForAsk } from "../lib/conversation"
import type { RemoteClient } from "../lib/remote-client"
import { Composer } from "./Composer"
import { MessageList } from "./MessageList"
import { TaskHistory } from "./TaskHistory"

interface TaskPanelProps {
	client: RemoteClient
}

export function TaskPanel({ client }: TaskPanelProps) {
	const [state, setState] = useState<ExtensionState | null>(null)
	const [partials, setPartials] = useState<Record<number, ClineMessage>>({})
	const [error, setError] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const [historyOpen, setHistoryOpen] = useState(false)

	// The bridge forwards straight into the same ProtoBus handlers the sidebar
	// uses, so subscribing here yields the identical state and partial messages.
	useEffect(() => {
		const cancelState = client.stream(
			"cline.StateService",
			"subscribeToState",
			{},
			{
				onMessage: (message: any) => {
					const json = message?.stateJson ?? message?.state_json
					if (typeof json !== "string") {
						return
					}
					try {
						setState(JSON.parse(json) as ExtensionState)
					} catch {
						// ignore malformed snapshot
					}
				},
				onError: (err) => setError(err.message),
			},
		)
		const cancelPartial = client.stream(
			"cline.UiService",
			"subscribeToPartialMessage",
			{},
			{
				onMessage: (message: any) => {
					if (typeof message?.ts !== "number") {
						return
					}
					setPartials((current) => ({ ...current, [message.ts]: message as ClineMessage }))
				},
				onError: (err) => setError(err.message),
			},
		)
		return () => {
			cancelState()
			cancelPartial()
		}
	}, [client])

	const run = useCallback(async (action: () => Promise<unknown>) => {
		setBusy(true)
		setError(null)
		try {
			await action()
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err))
		} finally {
			setBusy(false)
		}
	}, [])

	const messages = useMemo(() => mergeMessages(state?.clineMessages ?? [], partials), [state, partials])
	const pendingAsk = useMemo(() => findPendingAsk(messages), [messages])
	const plan = useMemo(() => (pendingAsk ? planForAsk(pendingAsk.ask) : null), [pendingAsk])
	const activeTask = state?.currentTaskItem
	const history = state?.taskHistory ?? []

	const respond = useCallback(
		(responseType: "yesButtonClicked" | "noButtonClicked" | "messageResponse", text = "") =>
			run(() =>
				client.request("cline.TaskService", "askResponse", {
					responseType,
					text,
					images: [],
					files: [],
				}),
			),
		[client, run],
	)

	const handleSubmitText = useCallback(
		(text: string) => {
			if (pendingAsk || activeTask) {
				void respond("messageResponse", text)
				return
			}
			void run(() => client.request("cline.TaskService", "newTask", { text, images: [], files: [] }))
		},
		[activeTask, client, pendingAsk, respond, run],
	)

	const toggleMode = useCallback(() => {
		const nextMode = state?.mode === "plan" ? 1 : 0
		void run(() => client.request("cline.StateService", "togglePlanActModeProto", { mode: nextMode }))
	}, [client, run, state?.mode])

	const openTask = useCallback(
		(id: string) => {
			setHistoryOpen(false)
			void run(() => client.request("cline.TaskService", "showTaskWithId", { value: id }))
		},
		[client, run],
	)

	const startNewTask = useCallback(() => {
		setHistoryOpen(false)
		void run(() => client.request("cline.TaskService", "clearTask", {}))
	}, [client, run])

	return (
		<>
			<div className="toolbar">
				<button
					className={`pill ${state?.mode === "plan" ? "plan" : "act"}`}
					disabled={busy}
					onClick={toggleMode}
					title="Toggle Plan/Act mode"
					type="button">
					{state?.mode === "plan" ? "Plan" : "Act"}
				</button>
				<button className="pill" onClick={() => setHistoryOpen((open) => !open)} type="button">
					History ({history.length})
				</button>
				{activeTask ? (
					<button
						className="pill"
						disabled={busy}
						onClick={() => void run(() => client.request("cline.TaskService", "cancelTask", {}))}
						type="button">
						Cancel task
					</button>
				) : null}
				{activeTask ? <span className="muted small">{activeTask.id}</span> : null}
			</div>

			{historyOpen ? (
				<TaskHistory currentTaskId={activeTask?.id} items={history} onNewTask={startNewTask} onSelect={openTask} />
			) : null}

			{error ? (
				<div className="toolbar">
					<span className="error">{error}</span>
				</div>
			) : null}

			<MessageList messages={messages} />

			<Composer
				busy={busy}
				hasActiveTask={Boolean(activeTask)}
				onRespond={(responseType) => void respond(responseType)}
				onSubmitText={handleSubmitText}
				plan={plan}
			/>
		</>
	)
}
