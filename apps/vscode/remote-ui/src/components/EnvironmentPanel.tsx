import type { ReactNode } from "react"
import { useEffect, useMemo, useState } from "react"
import {
	aggregateApiReqs,
	autoApprovalChips,
	type ClineMessage,
	type ExtensionState,
	filesTouched,
	formatCost,
	formatTokens,
	isAgentRunning,
	modelLabel,
	projectName,
	providerLabel,
	type SubagentRunSummary,
} from "../lib/conversation"
import {
	currentSubscription,
	disablePush,
	ensureSubscription,
	pushSupport,
	readApnsDevice,
	registerApnsDevice,
	reportSubscription,
	showTestNotification,
	unregisterApnsDevice,
} from "../lib/push"
import type { WelcomeInfo } from "../lib/remote-client"

// Short sha of this bundle, injected by vite.config.ts. Falls back to "dev" when
// the define is absent (unit tests, `bun test`).
const uiBuild = typeof __UI_BUILD__ === "string" ? __UI_BUILD__ : "dev"

interface EnvironmentPanelProps {
	state: ExtensionState | null
	messages: ClineMessage[]
	runs: SubagentRunSummary[]
	welcome: WelcomeInfo
	baseUrl: string
	/** Where push subscriptions are posted: the bridge's base, or the platform's push endpoint (ADR-0039). */
	pushBase?: string
	/** The VAPID public key to subscribe with: the host's, or the platform's in platform mode. */
	pushKey?: string
	/** Device token, used for HTTP calls that are not RPC frames (push subscription). */
	token: string
	onOpenAgents: () => void
	onClose?: () => void
}

type NotifyState = "checking" | "ready" | "needs-install" | "unsupported" | "denied" | "on" | "off" | "working"
type ApnsState = "checking" | "on" | "off" | "unconfigured" | "failed" | "working"

function Card({ children }: { children: ReactNode }) {
	return <section className="card">{children}</section>
}

function Row({ icon, label, value, title }: { icon: string; label?: string; value: string; title?: string }) {
	return (
		<div className="card-row" title={title ?? value}>
			<span className="card-icon">{icon}</span>
			<span className="card-label">{label}</span>
			<span className="card-value">{value}</span>
		</div>
	)
}

function basename(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
	return index === -1 ? path : path.slice(index + 1)
}

/** How many created files the Outputs section shows before "Show earlier files". */
const OUTPUT_PREVIEW_COUNT = 6

export function EnvironmentPanel({
	state,
	messages,
	runs,
	welcome,
	baseUrl,
	pushBase,
	pushKey,
	token,
	onOpenAgents,
	onClose,
}: EnvironmentPanelProps) {
	// Local mode: the host holds the VAPID key and takes the subscription on its own
	// listener. Platform mode (ADR-0039): the platform holds both, and the browser's
	// session cookie is the credential (the dashboard adds the bearer).
	const subscribeBase = pushBase ?? baseUrl
	const vapidKey = pushKey ?? welcome.pushPublicKey
	// The app's shell injects its APNs device token (P2c, ADR-0041): this page has no Web Push to offer. The
	// token is written before the page runs and never changes, so one read is enough (and keeps the effect stable).
	const apnsDevice = useMemo(readApnsDevice, [])
	const [showAllOutputs, setShowAllOutputs] = useState(false)
	const [notifyState, setNotifyState] = useState<NotifyState>("checking")
	const [notifyError, setNotifyError] = useState<string | null>(null)
	// The app's channel (P2c, ADR-0041): the shell injects the device token, the platform is told.
	const [apnsState, setApnsState] = useState<ApnsState>(apnsDevice ? "checking" : "off")
	const [apnsError, setApnsError] = useState<string | null>(null)
	const task = state?.currentTaskItem
	const totals = aggregateApiReqs(messages)
	const files = filesTouched(messages)
	const chips = autoApprovalChips(state)
	const running = runs.filter((run) => isAgentRunning(run.status)).length
	const model = modelLabel(state)
	const provider = providerLabel(state)
	const project = projectName(task?.cwdOnTaskInitialization) || "—"

	// The app's device: report it once and say what the platform answered (503 = no APNs key).
	useEffect(() => {
		if (!apnsDevice) {
			return
		}
		let cancelled = false
		void registerApnsDevice(subscribeBase, apnsDevice).then((report) => {
			if (cancelled) {
				return
			}
			setApnsState(report.ok ? "on" : report.status === 503 ? "unconfigured" : "failed")
			setApnsError(report.ok ? null : report.detail || `The platform answered ${report.status}.`)
		})
		return () => {
			cancelled = true
		}
	}, [apnsDevice, subscribeBase])

	const turnApnsOn = async () => {
		if (!apnsDevice) {
			return
		}
		setApnsState("working")
		setApnsError(null)
		const report = await registerApnsDevice(subscribeBase, apnsDevice)
		setApnsState(report.ok ? "on" : report.status === 503 ? "unconfigured" : "failed")
		setApnsError(report.ok ? null : report.detail || `The platform answered ${report.status}.`)
	}

	const turnApnsOff = async () => {
		if (!apnsDevice) {
			return
		}
		setApnsState("working")
		setApnsError(null)
		await unregisterApnsDevice(subscribeBase, apnsDevice.token)
		setApnsState("off")
	}

	// Reflect the browser's actual push state: unsupported / needs Home Screen
	// install / blocked / subscribed / not subscribed.
	useEffect(() => {
		let cancelled = false
		void (async () => {
			const support = pushSupport()
			if (support !== "ready") {
				if (!cancelled) {
					setNotifyState(support)
				}
				return
			}
			if (typeof Notification !== "undefined" && Notification.permission === "denied") {
				if (!cancelled) {
					setNotifyState("denied")
				}
				return
			}
			const subscription = await currentSubscription()
			if (!cancelled) {
				setNotifyState(subscription ? "on" : "off")
			}
		})()
		return () => {
			cancelled = true
		}
	}, [])

	const enableNotifications = async () => {
		if (!vapidKey) {
			setNotifyError("This host is not offering notifications yet.")
			return
		}
		setNotifyState("working")
		setNotifyError(null)
		try {
			const permission = await Notification.requestPermission()
			if (permission !== "granted") {
				setNotifyState(permission === "denied" ? "denied" : "off")
				return
			}
			const subscription = await ensureSubscription(vapidKey)
			await reportSubscription(subscribeBase, token, subscription)
			setNotifyState("on")
		} catch (error) {
			setNotifyError(error instanceof Error ? error.message : String(error))
			setNotifyState("off")
		}
	}

	const disableNotifications = async () => {
		setNotifyState("working")
		setNotifyError(null)
		try {
			await disablePush(subscribeBase, token)
			setNotifyState("off")
		} catch (error) {
			setNotifyError(error instanceof Error ? error.message : String(error))
			setNotifyState("on")
		}
	}

	const testNotification = async () => {
		setNotifyError(null)
		try {
			await showTestNotification()
		} catch (error) {
			setNotifyError(error instanceof Error ? error.message : String(error))
		}
	}

	// "Outputs" are the files the task created; "Changes" are the edits it made.
	const created = files.filter((file) => file.tool === "newFileCreated")
	const edited = files.filter((file) => file.tool !== "newFileCreated")
	const visibleCreated = showAllOutputs ? created : created.slice(-OUTPUT_PREVIEW_COUNT)
	const hiddenCreated = created.length - visibleCreated.length
	const adds = edited.reduce((sum, file) => sum + file.adds, 0)
	const removes = edited.reduce((sum, file) => sum + file.removes, 0)

	return (
		<div className="rail-panel">
			<div className="rail-head">
				<div className="rail-title">Environment</div>
				{onClose ? (
					<button aria-label="Close details" className="icon-btn rail-close" onClick={onClose} type="button">
						×
					</button>
				) : null}
			</div>
			<div className="rail-body">
				<Card>
					<Row
						icon="▣"
						label="Remote Control"
						title={`${welcome.deviceName} · bridge ${welcome.serverVersion}`}
						value={welcome.deviceName}
					/>
					<Row icon="▤" label="Project" title={task?.cwdOnTaskInitialization ?? project} value={project} />
					<Row icon="⑂" label="Model" title={provider ?? undefined} value={model ?? "Unknown model"} />
				</Card>

				<section className="rail-section">
					<h3>Outputs</h3>
					{created.length === 0 ? (
						<div className="muted small">No files created yet.</div>
					) : (
						<>
							<ul className="file-list">
								{visibleCreated.map((file) => (
									<li key={file.path} title={file.path}>
										<span className="file-icon">{"</>"}</span>
										<span className="file-name">{basename(file.path)}</span>
									</li>
								))}
							</ul>
							{hiddenCreated > 0 ? (
								<button className="rail-link" onClick={() => setShowAllOutputs(true)} type="button">
									Show earlier files ({hiddenCreated})
								</button>
							) : null}
							{showAllOutputs && created.length > OUTPUT_PREVIEW_COUNT ? (
								<button className="rail-link" onClick={() => setShowAllOutputs(false)} type="button">
									Show fewer
								</button>
							) : null}
						</>
					)}
				</section>

				<section className="rail-section">
					<h3>Changes</h3>
					{edited.length === 0 ? (
						<div className="muted small">No edits yet.</div>
					) : (
						<>
							<div className="changes-summary mono">
								<span className="plus">+{adds}</span>
								<span className="minus">−{removes}</span>
								<span className="muted small">
									{edited.length} file{edited.length === 1 ? "" : "s"}
								</span>
							</div>
							<ul className="file-list">
								{edited.map((file) => (
									<li key={file.path} title={file.path}>
										<span className="file-icon">±</span>
										<span className="file-name">{basename(file.path)}</span>
										<span className="file-stats mono">
											{file.adds > 0 ? <span className="plus">+{file.adds}</span> : null}
											{file.removes > 0 ? <span className="minus">−{file.removes}</span> : null}
										</span>
									</li>
								))}
							</ul>
						</>
					)}
				</section>

				<section className="rail-section">
					<h3>Agents</h3>
					<button className="rail-link" onClick={onOpenAgents} type="button">
						{running > 0 ? `Open agent map · ${running} running` : "Open agent map"}
						{runs.length > 0 ? <span className="muted small"> · {runs.length}</span> : null}
					</button>
				</section>

				<section className="rail-section">
					<h3>Usage</h3>
					<div className="stat-grid">
						<div>
							<div className="stat-value">{totals.calls}</div>
							<div className="muted small">model calls</div>
						</div>
						<div>
							<div className="stat-value">{formatTokens(totals.tokensIn)}</div>
							<div className="muted small">tokens in</div>
						</div>
						<div>
							<div className="stat-value">{formatTokens(totals.tokensOut)}</div>
							<div className="muted small">tokens out</div>
						</div>
						<div>
							<div className="stat-value">{formatCost(totals.cost)}</div>
							<div className="muted small">cost</div>
						</div>
					</div>
				</section>

				<section className="rail-section">
					<h3>Task</h3>
					<div className="rail-task-title">{task?.task || "No active task"}</div>
					<div className="chips">
						<span className={`chip ${state?.mode === "plan" ? "plan" : "act"}`}>
							{state?.mode === "plan" ? "Plan" : "Act"} mode
						</span>
						{chips.length > 0 ? (
							<span className="chip">{chips.length} auto-approved</span>
						) : (
							<span className="chip">manual</span>
						)}
						{state?.backgroundCommandRunning ? <span className="chip warn">background command</span> : null}
					</div>
				</section>

				<section className="rail-section">
					<h3>Bridge</h3>
					<div className="muted small mono">{baseUrl.replace(/^https?:\/\//, "")}</div>
					<div className="muted small">
						{welcome.deviceName} · v{welcome.serverVersion} · ui {uiBuild}
					</div>
				</section>

				<section className="rail-section">
					<h3>Notifications</h3>
					{apnsDevice ? (
						<>
							<div className="muted small">
								{apnsState === "unconfigured"
									? "The platform is not set up to notify the app yet."
									: apnsState === "failed"
										? "The platform refused this device."
										: apnsState === "off"
											? "Off — the platform will not notify this device."
											: "Notifications are delivered by the Clemlab Code app for this device. The system permission is in Settings → Notifications → Clemlab Code; this switch tells the platform whether to send to it."}
							</div>
							<div className="chips">
								{apnsState === "on" ? (
									<button className="rail-link" onClick={turnApnsOff} type="button">
										Turn off
									</button>
								) : apnsState === "off" || apnsState === "failed" ? (
									<button className="rail-link" onClick={turnApnsOn} type="button">
										Turn on
									</button>
								) : null}
							</div>
							{apnsError ? <div className="error small">{apnsError}</div> : null}
						</>
					) : notifyState === "unsupported" ? (
						<div className="muted small">This browser does not support Web Push.</div>
					) : notifyState === "needs-install" ? (
						<div className="muted small">
							Add this page to the Home Screen (Share → Add to Home Screen) and open it from there to turn on
							notifications. Safari only allows push in an installed web app.
						</div>
					) : notifyState === "denied" ? (
						<div className="muted small">
							Notifications are blocked for this app. Allow them in Settings → Notifications, then reopen the app.
						</div>
					) : (
						<>
							<div className="muted small">
								{notifyState === "on"
									? "On — you will be notified when a task finishes or needs your input."
									: "Get a notification when a task finishes or needs your input."}
							</div>
							<div className="chips">
								{notifyState === "on" ? (
									<>
										<button className="rail-link" onClick={testNotification} type="button">
											Send test
										</button>
										<button className="rail-link" onClick={disableNotifications} type="button">
											Turn off
										</button>
									</>
								) : (
									<button
										className="rail-link"
										disabled={notifyState === "working" || notifyState === "checking"}
										onClick={enableNotifications}
										type="button">
										{notifyState === "working" ? "Working…" : "Enable notifications"}
									</button>
								)}
							</div>
						</>
					)}
					{notifyError ? <div className="error small">{notifyError}</div> : null}
				</section>
			</div>
		</div>
	)
}
