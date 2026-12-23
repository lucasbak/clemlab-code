import type {
	CoreSessionEvent,
	ITelemetryService,
	PreparedRemoteConfigCoreIntegration,
	RestoreInput,
	RestoreResult,
	StartSessionResult,
} from "@cline/core"
import { formatModeSwitchNotice, type ModeSwitchNotice } from "@cline/shared"
import type { Mode } from "@shared/storage/types"
import { StateManager } from "@/core/storage/StateManager"
import type { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import { McpHub } from "@/services/mcp/McpHub"
import { Logger } from "@/shared/services/Logger"
import { assertClineProviderAvailable } from "./cline-provider-gate"
import type { ActiveSession } from "./cline-session-factory"
import type { SdkForegroundCommandCoordinator } from "./sdk-foreground-command-coordinator"
import { buildToolPolicies } from "./sdk-tool-policies"
import type { SdkSessionHost } from "./session-host"
import { VscodeSessionHost } from "./vscode-session-host"

type RequestToolApprovalHandler = NonNullable<Parameters<typeof VscodeSessionHost.create>[0]["requestToolApproval"]>
type AskQuestionHandler = NonNullable<Parameters<typeof VscodeSessionHost.create>[0]["askQuestion"]>
type EditorExecutorHandler = NonNullable<Parameters<typeof VscodeSessionHost.create>[0]["editorExecutor"]>
type ApplyPatchExecutorHandler = NonNullable<Parameters<typeof VscodeSessionHost.create>[0]["applyPatchExecutor"]>
type ReadFileExecutorHandler = NonNullable<Parameters<typeof VscodeSessionHost.create>[0]["readFileExecutor"]>

export interface SdkSessionLifecycleOptions {
	mcpHub: McpHub
	requestToolApproval: RequestToolApprovalHandler
	askQuestion: AskQuestionHandler
	/**
	 * The session the calling view shows: the focused session for the default view
	 * (sidebar and paired remote devices), the panel's own conversation for an
	 * editor-tab view. When omitted the focused session is used.
	 */
	getActiveSessionId?: () => string | undefined
	/** Custom `editor` executor (diff-view edit pipeline); replaces the SDK's disk writer. */
	editorExecutor?: EditorExecutorHandler
	/** Custom `apply_patch` executor (reverts the diff preview, then applies via the SDK default). */
	applyPatchExecutor?: ApplyPatchExecutorHandler
	/** Custom `read_files` executor (resolves relative paths against the workspace root). */
	readFileExecutor?: ReadFileExecutorHandler
	onSessionEvent: (event: CoreSessionEvent) => void
	/** Lazy factory for the VscodeTerminalManager (foreground terminal support). */
	getTerminalManager?: () => VscodeTerminalManager
	/** Registry of in-flight foreground executions for "Proceed While Running". */
	foregroundCommands?: SdkForegroundCommandCoordinator
	/** Resolves once the applicable remote config is ready for a new SDK session. */
	beforeStartSession?: () => Promise<void>
	/** Returns the latest prepared remote-config integration, if remote config is active. */
	getRemoteConfigIntegration?: () => PreparedRemoteConfigCoreIntegration | undefined
	/** Shared SDK telemetry service owned by SdkController. */
	telemetry?: ITelemetryService
	onSendStart?: (sessionId: string) => void
	onSendComplete: (sessionId: string) => Promise<void> | void
	onSendError: (error: unknown, sessionId: string) => Promise<void> | void
	/**
	 * Returns (and clears) a pending user-initiated plan/act switch recorded by
	 * SdkModeCoordinator for this session, so fireAndForgetSend — the single
	 * funnel for outbound turn sends — can stamp a <mode_notice> onto the next
	 * message. Consumed exactly once; null when no switch is pending.
	 */
	consumeModeSwitchNotice?: (sessionId: string) => ModeSwitchNotice | null
	onDidBecomeIdle?: () => void
}

function toSessionMode(mode: string | undefined): Mode | undefined {
	return mode === "plan" || mode === "act" ? mode : undefined
}

export class SdkSessionLifecycle {
	/**
	 * Live sessions by sessionId, in start order. Exactly one of them is
	 * focused — the one the task view shows, which every "active session" API
	 * below resolves to. The others are background tabs that keep running.
	 */
	private readonly sessions = new Map<string, ActiveSession>()
	/** The session the task view is showing; undefined when no session is open. */
	private focusedSessionId: string | undefined
	private sharedHost: SdkSessionHost | undefined
	private sharedHostPromise: Promise<SdkSessionHost> | undefined
	private sharedHostUnsubscribe: (() => void) | undefined
	/**
	 * Stops still in flight, keyed by sessionId. Mode/MCP rebuilds and
	 * follow-up resumes reuse the sessionId of the session they replace, and
	 * core cleanup is keyed by sessionId, so a same-id start that overlaps a
	 * stop would be torn down by the old session's late cleanup.
	 * startNewSession consults this map to enforce stop-before-start, the same
	 * sequencing the CLI uses.
	 */
	private readonly pendingStops = new Map<string, Promise<void>>()
	/**
	 * Counts turns started per session. A send whose promise settles after a
	 * newer turn began on the same session (Core drained a queued prompt) must
	 * not mark that session idle, or a passive rebuild could replace it mid-turn.
	 */
	private readonly turnGenerations = new WeakMap<ActiveSession, number>()
	/**
	 * Session starts that read the mode setting outside the rebuild lock (new
	 * task, edited message, checkpoint restore). Until one settles, the session
	 * it is building is not active yet, so a mode toggle waits for it instead
	 * of mistaking "no active session" for "nothing to rebuild".
	 */
	private readonly pendingStarts = new Set<Promise<void>>()
	/**
	 * Settles with each session's latest turn send. Core adds the prompt to the
	 * conversation only when its agent loop picks the turn up, so a turn
	 * aborted right after its send is missing from the session's messages
	 * until the send settles.
	 */
	private readonly turnSends = new WeakMap<ActiveSession, Promise<void>>()

	constructor(private readonly options: SdkSessionLifecycleOptions) {}

	/** The session the calling view shows: its own tab for an editor-tab view, else the focused one. */
	private get activeSession(): ActiveSession | undefined {
		const sessionId = this.options.getActiveSessionId?.() ?? this.focusedSessionId
		return sessionId ? this.sessions.get(sessionId) : undefined
	}

	/**
	 * Runs a session start, from reading the mode setting until the new
	 * session is active and its first turn is sent, as one tracked unit.
	 */
	async trackSessionStart<T>(operation: () => Promise<T>): Promise<T> {
		const run = operation()
		const settled = run.then(
			() => undefined,
			() => undefined,
		)
		this.pendingStarts.add(settled)
		try {
			return await run
		} finally {
			this.pendingStarts.delete(settled)
		}
	}

	/** Resolves once no tracked session start is in flight. */
	async waitForSessionStarts(): Promise<void> {
		while (this.pendingStarts.size > 0) {
			await Promise.all(this.pendingStarts)
		}
	}

	/** Waits for `session`'s latest turn send to settle; false if it is still in flight after `timeoutMs`. */
	async waitForTurnSend(session: ActiveSession, timeoutMs = 3000): Promise<boolean> {
		const send = this.turnSends.get(session)
		if (send && !(await this.waitForStop(send, timeoutMs))) {
			Logger.warn(`[SdkController] Timed out after ${timeoutMs}ms waiting for the turn of ${session.sessionId} to settle`)
			return false
		}
		return true
	}

	getActiveSession(): ActiveSession | undefined {
		return this.activeSession
	}

	/** A live session by id — focused or background. */
	getSession(sessionId: string): ActiveSession | undefined {
		return this.sessions.get(sessionId)
	}

	/** Every live session, focused included, in start order. */
	listSessions(): ActiveSession[] {
		return [...this.sessions.values()]
	}

	/** The id of the session the task view is showing. */
	getFocusedSessionId(): string | undefined {
		return this.focusedSessionId
	}

	/** True when `sessionId` is the session the task view is showing. */
	isFocused(sessionId: string): boolean {
		return this.focusedSessionId === sessionId
	}

	/**
	 * Makes an already-live session the one the task view shows. Background
	 * sessions keep running; focusing only changes which transcript is on
	 * screen. Returns false when the session is not live.
	 */
	focusSession(sessionId: string): boolean {
		if (!this.sessions.has(sessionId)) {
			return false
		}
		this.focusedSessionId = sessionId
		return true
	}

	setRunning(isRunning: boolean, sessionId?: string): void {
		const session = sessionId ? this.sessions.get(sessionId) : this.activeSession
		if (!session || session.isRunning === isRunning) {
			return
		}
		session.isRunning = isRunning
		if (isRunning) {
			this.turnGenerations.set(session, (this.turnGenerations.get(session) ?? 0) + 1)
		} else {
			this.options.onDidBecomeIdle?.()
		}
	}

	/** Records Core's queue length for a session; see ActiveSession.queuedPromptCount. */
	setQueuedPromptCount(count: number, sessionId?: string): void {
		const session = sessionId ? this.sessions.get(sessionId) : this.activeSession
		if (!session || session.queuedPromptCount === count) {
			return
		}
		session.queuedPromptCount = count
		if (count === 0 && !session.isRunning) {
			this.options.onDidBecomeIdle?.()
		}
	}

	async endActiveSession(
		reason: string,
		options: { awaitStop?: boolean; timeoutMs?: number } = {},
	): Promise<ActiveSession | undefined> {
		const activeSession = this.activeSession
		if (!activeSession) {
			return undefined
		}
		return this.endSession(activeSession.sessionId, reason, options)
	}

	/**
	 * Ends one session — focused or background: unsubscribes its listener and
	 * asks the host to stop it. Ending the focused session clears the focus:
	 * choosing which tab to show next is the Controller's job, so a background
	 * tab is never silently promoted into the task view.
	 */
	async endSession(
		sessionId: string,
		reason: string,
		options: { awaitStop?: boolean; timeoutMs?: number } = {},
	): Promise<ActiveSession | undefined> {
		const session = this.sessions.get(sessionId)
		if (!session) {
			return undefined
		}
		this.sessions.delete(sessionId)
		if (this.focusedSessionId === sessionId) {
			this.focusedSessionId = undefined
		}

		this.safeUnsubscribe(session, reason)
		const stopPromise = this.trackSessionStop(session.sdkHost, session.sessionId, reason)
		if (options.awaitStop) {
			const timeoutMs = options.timeoutMs ?? 3000
			const stopped = await this.waitForStop(stopPromise, timeoutMs)
			if (!stopped) {
				Logger.warn(
					`[SdkController] Timed out stopping SDK session ${session.sessionId} after ${timeoutMs}ms (${reason})`,
				)
			}
		}
		return session
	}

	/**
	 * Resolves once any in-flight stop for `sessionId` has settled. Callers that
	 * start a session outside startNewSession (e.g. on an isolated host) must
	 * wait here first, or the old session's late cleanup tears down the new one.
	 */
	async waitForPendingStop(sessionId: string): Promise<void> {
		const pendingStop = this.pendingStops.get(sessionId)
		if (pendingStop) {
			Logger.log(`[SdkController] Waiting for session ${sessionId} to stop before restarting it`)
			await pendingStop
		}
	}

	async updateActiveSessionModel(modelId: string): Promise<boolean> {
		const activeSession = this.activeSession
		if (!activeSession?.sdkHost.updateSessionModel) {
			return false
		}

		await activeSession.sdkHost.updateSessionModel(activeSession.sessionId, modelId)
		return true
	}

	async startNewSession(
		startInput: Parameters<VscodeSessionHost["start"]>[0],
		/**
		 * Session-scoped host (e.g. a CloudSessionHost) to start on instead of the
		 * shared local host. Its events are routed to onSessionEvent for as long
		 * as the session is active; tool policies are left to the host.
		 */
		hostOverride?: SdkSessionHost,
		/** Rechecked at every suspension point so a stale start cannot replace its successor. */
		shouldContinue: () => boolean = () => true,
		/**
		 * keepExisting leaves the focused session running as a background tab
		 * instead of ending it. New-task tabs pass this; rebuilds, resumes and
		 * edits of the focused task keep the default (replace) behavior.
		 */
		options: { keepExisting?: boolean } = {},
	): Promise<{ startResult: StartSessionResult; sdkHost: SdkSessionHost }> {
		if (!shouldContinue()) {
			throw new SessionStartSupersededError()
		}
		// Cloud hosts use their own managed model; local starts cover new, resumed, edited, and restored tasks.
		if (!hostOverride) {
			assertClineProviderAvailable(startInput.config?.providerId)
		}
		if (this.activeSession && !options.keepExisting) {
			await this.endActiveSession("startNewSession")
		}

		// Same-id starts must wait for the previous session's stop to finish;
		// see pendingStops. A fresh id cannot conflict, so it never waits.
		const requestedSessionId = startInput.config?.sessionId?.trim()
		if (requestedSessionId) {
			await this.waitForPendingStop(requestedSessionId)
			if (this.sessions.has(requestedSessionId)) {
				// A live session (a background tab) already owns this id: reusing the
				// id replaces it, so stop it before the replacement starts.
				await this.endSession(requestedSessionId, "startNewSession")
				await this.waitForPendingStop(requestedSessionId)
			}
		}
		if (!shouldContinue()) {
			throw new SessionStartSupersededError()
		}

		const autoApprovalSettings = StateManager.get().getGlobalSettingsKey("autoApprovalSettings")
		const toolPolicies =
			!hostOverride && autoApprovalSettings ? buildToolPolicies(autoApprovalSettings, this.options.mcpHub) : undefined

		const sdkHost = hostOverride ?? (await this.getOrCreateSharedHost())
		if (!shouldContinue()) {
			throw new SessionStartSupersededError()
		}

		const startResult = await sdkHost.start({
			...startInput,
			...(toolPolicies ? { toolPolicies } : {}),
		})
		if (!shouldContinue()) {
			await sdkHost.stop(startResult.sessionId)
			throw new SessionStartSupersededError()
		}
		const session: ActiveSession = {
			sessionId: startResult.sessionId,
			startConfig: startInput.config
				? {
						providerId: startInput.config.providerId,
						modelId: startInput.config.modelId,
					}
				: undefined,
			mode: toSessionMode(startInput.config?.mode),
			sdkHost,
			unsubscribe: hostOverride ? this.subscribeSessionHost(hostOverride) : () => {},
			startResult,
			isRunning: true,
			queuedPromptCount: 0,
		}
		this.sessions.set(session.sessionId, session)
		this.focusedSessionId = session.sessionId

		return { startResult, sdkHost }
	}

	/**
	 * Makes an already-running conversation on a session-scoped host the active
	 * session without starting a new one (e.g. reopening a cloud session that
	 * keeps running in its sandbox). Events flow to onSessionEvent until the
	 * session is ended; the host itself is not stopped when it is.
	 */
	async attachExistingSession(input: {
		sdkHost: SdkSessionHost
		sessionId: string
		startConfig?: ActiveSession["startConfig"]
		isRunning: boolean
		shouldContinue?: () => boolean
	}): Promise<ActiveSession> {
		if (input.shouldContinue?.() === false) {
			throw new SessionStartSupersededError()
		}
		if (this.activeSession) {
			await this.endActiveSession("attachExistingSession")
		}
		if (input.shouldContinue?.() === false) {
			throw new SessionStartSupersededError()
		}
		const session: ActiveSession = {
			sessionId: input.sessionId,
			startConfig: input.startConfig,
			sdkHost: input.sdkHost,
			unsubscribe: this.subscribeSessionHost(input.sdkHost),
			isRunning: input.isRunning,
			queuedPromptCount: 0,
		}
		this.sessions.set(session.sessionId, session)
		this.focusedSessionId = session.sessionId
		return session
	}

	async endActiveSessionIfHost(host: SdkSessionHost, reason: string): Promise<void> {
		if (this.activeSession?.sdkHost === host) {
			await this.endActiveSession(reason)
		}
	}

	private subscribeSessionHost(sdkHost: SdkSessionHost): () => void {
		return this.createSafeUnsubscribe(sdkHost.subscribe(this.options.onSessionEvent), "session-host")
	}

	async replaceActiveSession(options: {
		expectedSession: ActiveSession
		startInput: Parameters<VscodeSessionHost["start"]>[0]
		initialMessages?: Parameters<VscodeSessionHost["start"]>[0]["initialMessages"]
		disposeReason: string
	}): Promise<
		| {
				oldSessionId: string
				startResult: StartSessionResult
				sdkHost: SdkSessionHost
		  }
		| undefined
	> {
		const oldSession = this.activeSession
		if (!oldSession || oldSession !== options.expectedSession || oldSession.isRunning) {
			return undefined
		}

		const { sessionId: oldSessionId } = oldSession
		// Check before teardown, so a blocked rebuild keeps the live session.
		assertClineProviderAvailable(options.startInput.config?.providerId)

		// No need to await the stop here: callers reuse oldSessionId in the
		// startInput, and startNewSession waits on the pending stop for it.
		await this.endActiveSession(options.disposeReason)

		const { startResult, sdkHost } = await this.startNewSession({
			...options.startInput,
			...(options.initialMessages ? { initialMessages: options.initialMessages } : {}),
		})
		this.setRunning(false)

		return { oldSessionId, startResult, sdkHost }
	}

	async restoreActiveSession(input: RestoreInput): Promise<RestoreResult> {
		const activeSession = this.activeSession
		if (!activeSession) {
			throw new Error("No active SDK session to restore")
		}

		const sourceSessionId = activeSession.sessionId
		const restored = await activeSession.sdkHost.restore(input)
		if (!restored.startResult || !restored.sessionId) {
			return restored
		}

		const restoredSession: ActiveSession = {
			...activeSession,
			sessionId: restored.sessionId,
			startConfig: input.start?.config
				? {
						providerId: input.start.config.providerId,
						modelId: input.start.config.modelId,
					}
				: activeSession.startConfig,
			mode: toSessionMode(input.start?.config?.mode) ?? activeSession.mode,
			startResult: restored.startResult,
			isRunning: false,
			queuedPromptCount: 0,
		}
		if (restored.sessionId !== sourceSessionId) {
			this.sessions.delete(sourceSessionId)
		}
		this.sessions.set(restored.sessionId, restoredSession)
		this.focusedSessionId = restored.sessionId

		if (restored.sessionId !== sourceSessionId) {
			const stopPromise = this.trackSessionStop(activeSession.sdkHost, sourceSessionId, "restoreActiveSession")
			stopPromise.catch((error) => {
				Logger.warn(`[SdkController] Failed to stop source session after checkpoint restore: ${sourceSessionId}`, error)
			})
		}

		return restored
	}

	async dispose(reason = "SdkSessionLifecycle.dispose"): Promise<void> {
		// End every live session (background tabs included) so each gets its own
		// stop and unsubscribe before the shared host goes away.
		await Promise.all([...this.sessions.keys()].map((sessionId) => this.endSession(sessionId, reason, { awaitStop: true })))

		const sharedHost = this.sharedHost ?? (await this.sharedHostPromise?.catch(() => undefined))
		this.sharedHost = undefined
		this.sharedHostPromise = undefined
		this.sharedHostUnsubscribe?.()
		this.sharedHostUnsubscribe = undefined
		await sharedHost?.dispose(reason)
	}

	private createSafeUnsubscribe(unsubscribe: () => void, label: string): () => void {
		let unsubscribed = false
		return () => {
			if (unsubscribed) {
				return
			}
			unsubscribed = true
			try {
				unsubscribe()
			} catch (error) {
				Logger.warn(`[SdkController] Failed to unsubscribe SDK session listener (${label}):`, error)
			}
		}
	}

	private safeUnsubscribe(activeSession: ActiveSession, reason: string): void {
		activeSession.unsubscribe()
		Logger.debug(`[SdkController] Unsubscribed SDK session listener: ${activeSession.sessionId} (${reason})`)
	}

	private ensureSharedHostSubscription(sdkHost: SdkSessionHost): void {
		if (this.sharedHostUnsubscribe) {
			return
		}
		this.sharedHostUnsubscribe = this.createSafeUnsubscribe(sdkHost.subscribe(this.options.onSessionEvent), "shared-host")
	}

	/**
	 * Starts the session's stop and records it in pendingStops until it
	 * settles. The returned promise never rejects.
	 */
	private trackSessionStop(sdkHost: SdkSessionHost, sessionId: string, reason: string): Promise<void> {
		const startedAt = Date.now()
		const stopPromise = sdkHost
			.stop(sessionId)
			.then(() => {
				const elapsed = Date.now() - startedAt
				if (elapsed > 250) {
					Logger.log(`[SdkController] SDK session ${sessionId} stopped in ${elapsed}ms (${reason})`)
				}
			})
			.catch((error: unknown) => {
				Logger.warn(`[SdkController] Failed to stop SDK session ${sessionId} (${reason}):`, error)
			})
			.finally(() => {
				if (this.pendingStops.get(sessionId) === stopPromise) {
					this.pendingStops.delete(sessionId)
				}
			})
		this.pendingStops.set(sessionId, stopPromise)
		return stopPromise
	}

	private async waitForStop(stopPromise: Promise<void>, timeoutMs: number): Promise<boolean> {
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined
		try {
			const timeout = new Promise<"timeout">((resolve) => {
				timeoutHandle = setTimeout(() => resolve("timeout"), timeoutMs)
			})
			const result = await Promise.race([stopPromise.then(() => "stopped" as const), timeout])
			return result === "stopped"
		} finally {
			clearTimeout(timeoutHandle)
		}
	}

	private async getOrCreateSharedHost(): Promise<SdkSessionHost> {
		if (this.sharedHost) {
			this.ensureSharedHostSubscription(this.sharedHost)
			return this.sharedHost
		}
		if (!this.sharedHostPromise) {
			// Host-lifetime dependencies only. Anything task/session-specific must be
			// supplied to sdkHost.start(...), otherwise it can leak across reused sessions.
			this.sharedHostPromise = VscodeSessionHost.create({
				mcpHub: this.options.mcpHub,
				requestToolApproval: this.options.requestToolApproval,
				askQuestion: this.options.askQuestion,
				editorExecutor: this.options.editorExecutor,
				applyPatchExecutor: this.options.applyPatchExecutor,
				readFileExecutor: this.options.readFileExecutor,
				getTerminalManager: this.options.getTerminalManager,
				foregroundCommands: this.options.foregroundCommands,
				beforeStartSession: this.options.beforeStartSession,
				getRemoteConfigIntegration: this.options.getRemoteConfigIntegration,
				telemetry: this.options.telemetry,
			})
				.then((sdkHost) => {
					this.ensureSharedHostSubscription(sdkHost)
					this.sharedHost = sdkHost
					return sdkHost
				})
				.finally(() => {
					this.sharedHostPromise = undefined
				})
		}
		return this.sharedHostPromise
	}

	fireAndForgetSend(
		sdkHost: SdkSessionHost,
		sessionId: string,
		prompt: string,
		images?: string[],
		files?: string[],
		delivery?: "queue" | "steer",
	): void {
		// Captured by object identity, not sessionId: rebuilds (mode change) reuse
		// the same sessionId for the replacement session, so only reference
		// equality can tell this send's session apart from a successor. If the
		// session was replaced by the time the send settles, the settle callbacks
		// must not run bookkeeping against the successor (e.g. flipping a live
		// auto-continued run to isRunning=false, which makes the event coordinator
		// treat the new turn's completion as a cancelled-turn straggler). The
		// same applies within one session when Core drains a queued prompt into
		// a new turn before this send's promise settles.
		const sessionAtSend = this.sessions.get(sessionId)
		const turnAtSend = sessionAtSend ? (this.turnGenerations.get(sessionAtSend) ?? 0) : 0
		const isSuperseded = (label: string): boolean => {
			const liveSession = this.sessions.get(sessionId)
			const liveTurn = liveSession ? (this.turnGenerations.get(liveSession) ?? 0) : 0
			if (liveSession !== undefined && liveSession === sessionAtSend && liveTurn === turnAtSend) {
				return false
			}
			Logger.debug(`[SdkController] Ignoring ${label} of superseded send for session: ${sessionId}`)
			return true
		}
		// Mark a preceding user-initiated mode switch on this message so the model
		// sees exactly when the rules changed, instead of only inferring it from
		// the user_input mode attribute flipping (mirrors the CLI's
		// run-interactive stamping). The notice survives prepareTurnInput's
		// normalizeUserInput sanitize and is hidden from display surfaces by
		// stripModeNotices.
		const notice = this.options.consumeModeSwitchNotice?.(sessionId)
		const noticedPrompt = notice ? `${formatModeSwitchNotice(notice.from, notice.to)}\n${prompt}` : prompt
		this.options.onSendStart?.(sessionId)
		const send = sdkHost.send({
			sessionId,
			prompt: noticedPrompt,
			userImages: images,
			userFiles: files,
			delivery,
		})
		if (sessionAtSend && delivery !== "queue" && delivery !== "steer") {
			this.turnSends.set(
				sessionAtSend,
				send.then(
					() => undefined,
					() => undefined,
				),
			)
		}
		send.then(async () => {
			if (delivery === "queue" || delivery === "steer") {
				Logger.log(`[SdkController] Message queued for session: ${sessionId}`)
				return
			}
			if (isSuperseded("completion")) {
				return
			}
			Logger.log(`[SdkController] Agent turn completed for session: ${sessionId}`)
			this.setRunning(false, sessionId)
			await this.options.onSendComplete(sessionId)
		}).catch(async (error: unknown) => {
			if (isAbortError(error)) {
				Logger.debug(`[SdkController] Agent turn aborted (expected): ${sessionId}`)
				return
			}
			if (isSuperseded("failure")) {
				return
			}
			Logger.error("[SdkController] Agent turn failed:", error)
			this.setRunning(false, sessionId)
			await this.options.onSendError(error, sessionId)
		})
	}
}

export class SessionStartSupersededError extends Error {
	constructor() {
		super("Session start was superseded")
		this.name = "SessionStartSupersededError"
	}
}

export function isAbortError(error: unknown): boolean {
	if (error instanceof Error) {
		return error.name === "AbortError" || error.message.toLowerCase().includes("aborted")
	}
	return false
}
