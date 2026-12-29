// Replaces classic src/core/controller/index.ts (see origin/main)
//
// The SDK-backed Controller. It provides the same interface as the classic
// Controller but delegates session lifecycle (initTask, askResponse,
// cancelTask, …) to the Cline SDK (@cline/core) and bridges SDK events to
// the webview's gRPC streams.

import { AsyncLocalStorage } from "node:async_hooks"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
	buildConfiguredAgentToolName,
	type CompareCheckpointResult,
	type ConfiguredAgentConfig,
	createRestoredCheckpointMetadata,
	createUserInstructionConfigService,
	ensureChatWorkspace,
	findCheckpointForRun,
	getProviderAuthStorageId,
	loadConfiguredAgentConfigs,
	loadRulesForSystemPromptFromRecords,
	type PreparedRemoteConfigCoreIntegration,
	type RuleConfig,
	readSessionCheckpointHistory,
	resolveDefaultMcpSettingsPath,
	type SessionHistoryRecord,
	setTelemetryOptOutGlobally,
	type UserInstructionConfigService,
} from "@cline/core"
import { formatDisplayUserInput, type RemoteConfig, type RemoteConfigBundle } from "@cline/shared"
import { isWorkspaceTrusted, trustWorkspace } from "@cline/shared/storage"
import type { ApiConfiguration } from "@shared/api"
import type { ChatContent } from "@shared/ChatContent"
import { CLINE_ACCOUNT_AUTH_ERROR_MESSAGE } from "@shared/ClineAccount"
import { mentionRegexGlobal } from "@shared/context-mentions"
import type { ClineApiReqInfo, ClineMessage, ExtensionState, OpenTaskTab } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import { DeleteAllTaskHistoryCount, type GetTaskHistoryRequest, TaskHistoryArray, TaskResponse } from "@shared/proto/cline/task"
import type { Settings } from "@shared/storage/state-keys"
import type { Mode } from "@shared/storage/types"
import type { TelemetrySetting } from "@shared/TelemetrySetting"
import type { ClineCheckpointRestore } from "@shared/WebviewMessage"
import { HookDiscoveryCache } from "@/core/hooks/HookDiscoveryCache"
import { parseMentions } from "@/core/mentions"
import { ensureMcpServersDirectoryExists, getWindowWorkspaceRoots } from "@/core/storage/disk"
import { clearSdkRemoteConfig, refreshSdkRemoteConfig } from "@/core/storage/remote-config/sdk-refresh"
import { StateManager } from "@/core/storage/StateManager"
import { WorkspaceRootManager } from "@/core/workspace/WorkspaceRootManager"
import { HostProvider } from "@/hosts/host-provider"
import { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import { ExtensionRegistryInfo } from "@/registry"
import { ensureRemoteControlArmed, releaseRemoteControlArm } from "@/remote/exposure"
import { isRemoteViewId } from "@/remote/view"
import { OcaAuthService } from "@/services/auth/oca/OcaAuthService"
import { UrlContentFetcher } from "@/services/browser/UrlContentFetcher"
import { ClineError } from "@/services/error/ClineError"
import { McpHub } from "@/services/mcp/McpHub"
import { telemetryService } from "@/services/telemetry"
import type { ClineExtensionContext } from "@/shared/cline"
import { toLegacyApiProvider } from "@/shared/model-catalog/provider-helpers"
import { ShowMessageRequest, ShowMessageType } from "@/shared/proto/host/window"
import { Logger } from "@/shared/services/Logger"
import { isClineManagedProvider } from "@/shared/utils/cline"
import { arePathsEqual, getDesktopDir } from "@/utils/path"
import { ClineAccountService } from "./account-service"
import { AuthService, LogoutReason } from "./auth-service"
import { BUILTIN_SLASH_COMMANDS } from "./builtin-slash-commands"
import { assertClineProviderAvailable } from "./cline-provider-gate"
import { buildStartSessionInput, createHistoryItemFromSession } from "./cline-session-factory"
import { MessageIdMinter } from "./message-id-minter"
import { MessageTranslatorState, reshapeErrorForWebview } from "./message-translator"
import { createProviderCatalog } from "./model-catalog/catalog"
import type { Disposable, ProviderCatalog, ProviderConfigChange, ProviderConfigStore } from "./model-catalog/contracts"
import { parseProviderId } from "./model-catalog/provider-id"
import { createProviderConfigStore } from "./model-catalog/store"
import {
	PROVIDER_FAILURE_ERROR_TYPE,
	PROVIDER_FAILURE_PHASE,
	type ProviderFailureTelemetry,
	ProviderFailureTelemetryTurnGate,
} from "./provider-failure-telemetry"
import { RemoteConfigRefreshCoordinator } from "./remote-config-refresh-coordinator"
import {
	findVisibleCheckpointUserMessageByRun,
	getCheckpointRunCountForMessage,
	isVisibleCheckpointUserMessage,
} from "./sdk-checkpoints"
import { SdkCompactionCoordinator } from "./sdk-compaction-coordinator"
import { SdkDiffEditCoordinator } from "./sdk-diff-edit-coordinator"
import { SdkFollowupCoordinator } from "./sdk-followup-coordinator"
import { SdkForegroundCommandCoordinator } from "./sdk-foreground-command-coordinator"
import { SdkInteractionCoordinator, type SdkInteractionSink } from "./sdk-interaction-coordinator"
import { SdkMcpCoordinator } from "./sdk-mcp-coordinator"
import {
	nextTranscriptTs,
	SdkMessageCoordinator,
	type SdkMessageSink,
	type SessionEventListener,
} from "./sdk-message-coordinator"
import { SdkModeCoordinator } from "./sdk-mode-coordinator"
import { SdkProviderChangeCoordinator } from "./sdk-provider-change-coordinator"
import { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import { SdkSessionConfigChangeCoordinator } from "./sdk-session-config-change-coordinator"
import { SdkSessionEventCoordinator } from "./sdk-session-event-coordinator"
import { SdkSessionHistoryLoader } from "./sdk-session-history-loader"
import { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import { SdkSessionRebuildScheduler } from "./sdk-session-rebuild-scheduler"
import { SdkTaskControlCoordinator } from "./sdk-task-control-coordinator"
import { SdkTaskHistory, sessionHistoryRecordToHistoryItem } from "./sdk-task-history"
import { SdkTaskStartCoordinator } from "./sdk-task-start-coordinator"
import { createVscodeSdkTelemetryHandle, type VscodeSdkTelemetryHandle } from "./sdk-telemetry"
import { isToolAutoApproved } from "./sdk-tool-policies"
import {
	extractSdkUserText,
	findSdkUserMessageIndexByOrdinal,
	getSdkCheckpointRunCountForMessageIndex,
	isSyntheticSdkUserMessage,
	type SdkUserMessage,
} from "./sdk-user-message-mapping"
import { readCurrentMessages } from "./session-host"
import { FocusedInteractionSink, FocusedMessageSink, type SessionRuntime } from "./session-runtime"
import { buildDisabledWorkflowNames, expandSlashCommands } from "./slash-command-expansion"
import { StatePostDebouncer } from "./state-post-debouncer"
import { SubagentRegistry } from "./subagent-registry"
import { createTaskProxy, type TaskProxy } from "./task-proxy"
import { syncTelemetrySettingFromSharedGlobalSettings } from "./telemetry-settings-sync"
import { TurnStateTracker } from "./turn-state-tracker"
import { createWorkspaceFileReadExecutor } from "./vscode-file-read-executor"
import { VscodeSessionHost } from "./vscode-session-host"
import type { VscodeTerminalExecutionMode } from "./vscode-terminal-execution-mode"
import { WebviewGrpcBridge } from "./webview-grpc-bridge"
import { resolveWorkspaceManagerPaths, resolveWorkspaceRootPath } from "./workspace-root"

/**
 * Log a stub warning and return undefined.
 */
function stubWarn(name: string): void {
	Logger.warn(`[SdkController] STUB: ${name} not yet implemented`)
}

function metadataNumber(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): number | undefined {
	const value = metadata?.[key]
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function usesClineAccountAuth(providerId: string): boolean {
	return getProviderAuthStorageId(providerId) === "cline"
}

function metadataBoolean(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): boolean | undefined {
	const value = metadata?.[key]
	return typeof value === "boolean" ? value : undefined
}

function metadataString(metadata: SessionHistoryRecord["metadata"] | undefined, key: string): string | undefined {
	const value = metadata?.[key]
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function dateStringToTimestamp(value: string | null | undefined): number {
	if (!value) {
		return 0
	}
	const timestamp = Date.parse(value)
	return Number.isFinite(timestamp) ? timestamp : 0
}

function historyItemToTaskResponse(item: HistoryItem): TaskResponse {
	return TaskResponse.create({
		id: item.id,
		task: formatDisplayUserInput(item.task),
		ts: item.ts,
		isFavorited: item.isFavorited ?? false,
		size: item.size ?? 0,
		totalCost: item.totalCost ?? 0,
		tokensIn: item.tokensIn ?? 0,
		tokensOut: item.tokensOut ?? 0,
		cacheWrites: item.cacheWrites ?? 0,
		cacheReads: item.cacheReads ?? 0,
		isLegacy: item.isLegacy ?? false,
	})
}

/**
 * A task start that failed before it had a session, kept so the footer's
 * Retry (or a prompt typed into the composer) can run it again: a local start
 * refused with "Sign in to Cline". `task` is the task view that shows the error.
 */
interface StartRetry {
	task: TaskProxy
	prompt: string
	images?: string[]
	/**
	 * The error was shown on a task that already had a conversation, such as
	 * a failed edit or checkpoint restore, rather than on a new task that
	 * failed before its session was created.
	 */
	hasConversation: boolean
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

/** How many shared conversations are remembered across reloads. */
const MAX_REMEMBERED_SHARED_TASKS = 50
// Conversations reopened after a window reload. A window closed with a dozen
// tabs should not open a session (and read its transcript) for every one of them
// on every activation, so the newest few come back and the rest stay in history.
const MAX_RESTORED_OPEN_TASKS = 3

export class Controller {
	// Per-session conversation state, keyed by session id. The task view shows
	// the focused one; the others are background tabs that keep running.
	private readonly runtimes = new Map<string, SessionRuntime>()
	// The task view's task (the focused tab). Its runtime owns the transcript,
	// translator, turn state and pending interactions for that session.
	private focusedTask?: TaskProxy
	// Depth of in-flight RPCs that came from a paired remote device (see
	// runRemoteOriginatedTask). A task started while it is > 0 is shared with
	// remote devices from the start.
	private remoteOriginatedTasks = 0
	// True once this window has reopened the conversations it inherited from the
	// previous one (see restoreOpenTabs).
	private openTabsRestored = false
	// True while that reopen is in flight: state pushes must not remember the
	// half-restored tab list over the record they are reading.
	private restoringOpenTabs = false
	// This window's workspace identity, for the tabs it remembers (see openTabsWorkspaceKey).
	private openTabsWorkspace?: string
	private readonly messageMinter: MessageIdMinter
	private readonly idleTranslator: MessageTranslatorState
	private readonly idleTurnState: TurnStateTracker
	/**
	 * Per-view conversation focus. The default view (the sidebar, and every paired
	 * remote device) shows the host's focused task; an editor-tab panel is its own
	 * view with its own conversation, bound for the duration of each of its calls
	 * by `runInView`.
	 */
	// `undefined` is the default view: the store is cleared explicitly when work
	// that outlives a panel's request runs on the host's behalf (runInDefaultView).
	private readonly viewContext = new AsyncLocalStorage<{ viewId: string } | undefined>()
	private readonly viewTaskIds = new Map<string, string>()
	// Configured agent files (`subagent_<name>` tools) read for the current
	// workspace root, so a subagent run can be labelled with its pinned model.
	private configuredAgentConfigsCache?: { workspaceRoot: string | undefined; configs: ConfiguredAgentConfig[] }
	// Stable sinks handed to the coordinators, which are built once before any
	// task exists. Each call resolves the focused session's coordinator.
	private readonly messageSink: FocusedMessageSink
	private readonly interactionSink: FocusedInteractionSink
	private readonly sessionEventListeners = new Set<SessionEventListener>()
	// SDK session state and the coordinators that drive it.
	private sessions: SdkSessionLifecycle
	private sessionRebuilds: SdkSessionRebuildScheduler
	private diffEdits: SdkDiffEditCoordinator
	private sessionConfigBuilder: SdkSessionConfigBuilder
	private taskHistory: SdkTaskHistory
	private mode: SdkModeCoordinator
	private mcpTools: SdkMcpCoordinator
	private sessionConfigChanges: SdkSessionConfigChangeCoordinator
	private providerChanges: SdkProviderChangeCoordinator
	private followups: SdkFollowupCoordinator
	private taskControl: SdkTaskControlCoordinator
	private taskStart: SdkTaskStartCoordinator
	private compaction: SdkCompactionCoordinator
	private sessionEvents: SdkSessionEventCoordinator
	private sessionHistory: SdkSessionHistoryLoader
	private readonly sdkTelemetry: VscodeSdkTelemetryHandle
	private readonly providerFailureTelemetryTurnGate = new ProviderFailureTelemetryTurnGate()
	private readonly providerConfigStore: ProviderConfigStore
	private readonly providerCatalog: ProviderCatalog
	private readonly providerConfigStoreSubscription: Disposable
	private providerConfigStatePostScheduled = false
	// Debounces/coalesces postStateToWebview() calls — see StatePostDebouncer.
	private static readonly STATE_POST_DEBOUNCE_MS = 50
	private readonly statePostDebouncer: StatePostDebouncer

	// Bridges SDK events to the webview's gRPC streams.
	private grpcBridge: WebviewGrpcBridge

	/**
	 * Presents the Task interface that gRPC handlers expect: the focused
	 * session's TaskProxy. Assigning installs (or clears) the task view; the
	 * session's runtime is created on first install.
	 */
	get task(): TaskProxy | undefined {
		return this.taskForView()
	}

	set task(task: TaskProxy | undefined) {
		const viewId = this.currentViewId()
		if (viewId) {
			// An editor-tab panel's own conversation. The host's focus (the sidebar
			// and paired remote devices) is left alone.
			this.setViewTask(viewId, task)
			return
		}
		const previous = this.focusedTask
		const conversationChanged = previous?.taskId !== task?.taskId
		if (conversationChanged) {
			// The task view is moving to (or from) a different conversation: a new
			// tab, a history open, a resume, a close. Bump the replica fence before
			// the install so the snapshot that follows makes clients replace the
			// transcript they hold instead of merging the two conversations' rows —
			// `seq` is process-wide, so the new conversation's rows would otherwise
			// look like newer rows of the one the client still shows.
			this.messageMinter.bumpEpoch()
		}
		this.focusedTask = task
		// The view's conversation owns the session focus: a live tab takes it, a
		// task with no live session (a history open, a new draft) leaves no session
		// focused — so "the active session" can never resolve to a background tab
		// the user is not looking at.
		this.sessions.setFocusedSessionId?.(task && this.sessions.getSession?.(task.taskId) ? task.taskId : undefined)
		// The task view's conversation is the one getGlobalSettingsKey() resolves
		// against: switching tabs swaps in that tab's own settings overlay, so one
		// conversation's model/mode/auto-approval never leaks into another.
		void this.stateManager.focusTask(task?.taskId)
		if (!task) {
			// A conversation whose session is still live keeps its runtime: it is a
			// background tab that keeps streaming while the view shows the new-task
			// screen. So does one an editor tab still shows. Only a task with
			// nothing behind it is disposed.
			if (previous && !this.sessions.getSession?.(previous.taskId) && !this.isShownInAnyView(previous.taskId)) {
				this.disposeRuntime(previous)
			}
			if (conversationChanged) {
				// The home view's phase comes from the idle tracker, whose seq was minted
				// at construction. Re-stamp it for the same reason the incoming tab's is
				// touched below: a client that keeps only the highest-seq TurnState would
				// drop it and keep the closed conversation's phase on the home view.
				this.idleTurnState.touch()
			}
			return
		}
		this.ensureRuntime(task)
		if (conversationChanged) {
			// The conversation we are handing over holds a turnState stamped before
			// the one we left, and the webview keeps only the highest-seq TurnState:
			// it would keep the other conversation's phase and show "thinking" with
			// a Cancel button on a conversation that is not running. Re-stamp the
			// phase as the newest so the client adopts it.
			this.turnStateTracker.touch()
		}
		if (
			previous &&
			previous !== task &&
			!this.sessions.getSession?.(previous.taskId) &&
			!this.isShownInAnyView(previous.taskId)
		) {
			// The view moved on from a task whose session is gone (history open,
			// rebuild, edited message, checkpoint restore): drop its runtime. A
			// still-live session keeps its runtime so the tab streams in the
			// background, and so does a conversation an editor tab is showing.
			this.disposeRuntime(previous)
		}
	}

	/** The focused session's runtime, or undefined when no task is shown. */
	private get focusedRuntime(): SessionRuntime | undefined {
		return this.runtimeFor(this.taskForView()?.taskId)
	}

	/**
	 * Runs `fn` with `viewId` as the calling view. The default view (undefined —
	 * the sidebar and every paired remote device) shows the host's focused task;
	 * an editor-tab panel is its own view with its own conversation.
	 *
	 * The binding is per call so the getters below (task, focusedRuntime, and
	 * everything derived from them: turn state, translator, interactions,
	 * settings overlay, active session) resolve against the calling view without
	 * an id threaded through every coordinator.
	 */
	runInView<T>(viewId: string | undefined, fn: () => T): T {
		return viewId ? this.viewContext.run({ viewId }, fn) : fn()
	}

	/**
	 * Runs `fn` in the default view — the host's focused task — whatever view the
	 * caller is bound to.
	 *
	 * `runInView` binds the view for the duration of a request, and Node's async
	 * context carries that binding into every timer and promise the request
	 * creates: the debounced state flush, and the session callbacks a panel's
	 * send registers. Those outlive the request and must not keep acting as the
	 * panel — a flush built under a panel's view would hand the panel's
	 * conversation to the sidebar as its own, and a session's turn callbacks
	 * would resolve `this.task` against whatever that panel happens to show by
	 * then. Work that outlives the request runs here instead, exactly as it does
	 * for a session the sidebar started.
	 */
	runInDefaultView<T>(fn: () => T): T {
		// `viewContext` is absent on prototype-based test doubles, which have no views.
		if (!this.viewContext) {
			return fn()
		}
		return this.viewContext.run(undefined, fn)
	}

	/** The id of the view the current call belongs to, or undefined for the default view. */
	currentViewId(): string | undefined {
		// `viewContext` is absent on prototype-based test doubles, which have no views.
		return this.viewContext?.getStore()?.viewId
	}

	/** The conversation the calling view is showing. */
	private taskForView(): TaskProxy | undefined {
		const viewId = this.currentViewId()
		if (!viewId) {
			return this.focusedTask
		}
		const taskId = this.viewTaskIds?.get(viewId)
		return taskId ? this.runtimeFor(taskId)?.task : undefined
	}

	/**
	 * Installs (or clears) the conversation an editor-tab panel shows. Only that
	 * view's replica is fenced: the epoch bump makes its next snapshot replace the
	 * transcript it holds, and the other views' next snapshots (authoritative for
	 * their own conversation) replace theirs unchanged.
	 */
	private setViewTask(viewId: string, task: TaskProxy | undefined): void {
		const previousTaskId = this.viewTaskIds.get(viewId)
		if (!task) {
			if (previousTaskId) {
				this.viewTaskIds.delete(viewId)
				if (previousTaskId !== this.focusedTask?.taskId) {
					// The panel's tab is closed; its runtime goes with it unless the
					// host (or another view) still shows that conversation, or a
					// session is still running behind it.
					const runtime = this.runtimeFor(previousTaskId)
					if (runtime && !this.isShownInAnyView(previousTaskId) && !this.sessions.getSession?.(previousTaskId)) {
						this.disposeRuntime(runtime.task)
					}
				}
			}
			return
		}
		const conversationChanged = previousTaskId !== task.taskId
		this.ensureRuntime(task)
		this.viewTaskIds.set(viewId, task.taskId)
		if (conversationChanged) {
			this.messageMinter.bumpEpoch()
			this.runtimeFor(task.taskId)?.turnState.touch()
			if (previousTaskId) {
				// The conversation the tab moved on from: drop its runtime unless
				// the host, another tab, or a live session still needs it. A
				// conversation opened from history has no session behind it, so
				// without this its transcript would stay in memory for good.
				const previous = this.runtimeFor(previousTaskId)
				if (previous && !this.isShownInAnyView(previousTaskId) && !this.sessions.getSession?.(previousTaskId)) {
					this.disposeRuntime(previous.task)
				}
			}
		}
	}

	/**
	 * Whether a conversation is on screen in some view: the host's task view (the
	 * sidebar, what paired remote devices mirror) or an editor tab. A runtime is
	 * only dropped when no view shows its conversation any more and no session is
	 * running behind it.
	 */
	isShownInAnyView(taskId: string | undefined): boolean {
		if (!taskId) {
			return false
		}
		if (this.focusedTask?.taskId === taskId) {
			return true
		}
		for (const boundTaskId of this.viewTaskIds?.values() ?? []) {
			if (boundTaskId === taskId) {
				return true
			}
		}
		return false
	}

	/**
	 * Lets go of a view that is going away (its editor tab closed): the
	 * conversation stops streaming into it, and its runtime is dropped unless the
	 * host, another view, or a live session still needs it.
	 */
	releaseView(viewId: string): void {
		this.setViewTask(viewId, undefined)
	}

	/**
	 * Points the host's task view — the sidebar, and every paired remote device
	 * that has not chosen a conversation of its own — at a conversation that is
	 * already open in an editor tab, without re-reading its transcript from
	 * history. The conversation the view leaves keeps its runtime: the tab that
	 * shows it is still on screen.
	 *
	 * The session focus and the settings overlay move with it, exactly as they
	 * do for a tab the user picked in the sidebar (see focusTask): the sidebar's
	 * model, mode and composer read the conversation they act on, so a
	 * conversation focused here would otherwise be sent with the model of the
	 * one the view left.
	 */
	async followConversation(taskId: string): Promise<void> {
		const runtime = this.runtimeFor(taskId)
		if (!runtime || this.focusedTask?.taskId === taskId) {
			return
		}
		this.sessions.focusSession?.(taskId)
		this.task = runtime.task
		try {
			await this.stateManager.focusTask?.(taskId)
		} catch (error) {
			Logger.debug(`[SdkController] followConversation: could not focus task settings: ${error}`)
		}
		await this.postStateToWebview()
	}

	/** The runtime that owns `sessionId`'s transcript — focused or background. */
	private runtimeFor(sessionId: string | undefined): SessionRuntime | undefined {
		if (!sessionId) {
			return undefined
		}
		const direct = this.runtimes.get(sessionId)
		if (direct) {
			return direct
		}
		// A start whose returned id differed from the requested one re-keys the task
		// proxy; re-key the registry entry too so the map stays the source of truth.
		for (const runtime of this.runtimes.values()) {
			if (runtime.task.taskId === sessionId) {
				this.runtimes.delete(runtime.sessionId)
				runtime.sessionId = sessionId
				this.runtimes.set(sessionId, runtime)
				return runtime
			}
		}
		return undefined
	}

	/** The focused session's message translator (the idle one when no task is shown). */
	private get messageTranslatorState(): MessageTranslatorState {
		return this.focusedRuntime?.translator ?? this.idleTranslator
	}

	/** The focused session's authoritative turn state. */
	private get turnStateTracker(): TurnStateTracker {
		return this.focusedRuntime?.turnState ?? this.idleTurnState
	}

	/** Message channel for the focused session (the coordinators' stable sink). */
	private get messages(): SdkMessageSink {
		return this.messageSink
	}

	/** Interaction channel for the focused session (approvals, ask_question). */
	private get interactions(): SdkInteractionSink {
		return this.interactionSink
	}

	/** The interaction coordinator for `sessionId`, defaulting to the focused session. */
	private interactionsFor(sessionId: string | undefined): SdkInteractionSink {
		return this.runtimeFor(sessionId)?.interactions ?? this.interactionSink
	}

	/**
	 * Creates the conversation state for a task: its own translator, turn-state
	 * tracker, message coordinator and interaction coordinator, all sharing the
	 * process-wide minter so message ids never collide across tabs.
	 */
	private createRuntime(task: TaskProxy): SessionRuntime {
		const sessionId = task.taskId
		const translator = new MessageTranslatorState(
			this.messageMinter,
			() => this.getSessionProviderId(sessionId) ?? this.getActiveProviderId(),
			() => this.getDisplayedTaskMode(),
			() => this.lastKnownWorkspaceRoot,
			() => this.getTaskModelId() ?? this.getSessionModelId(sessionId),
			// Configured agents can pin their own model; everything else runs on
			// this conversation's model, so the Agent map can name the model.
			(toolName) => this.resolveSubagentModelId(toolName, sessionId),
		)
		const turnState = new TurnStateTracker(this.messageMinter)
		const messages = new SdkMessageCoordinator({
			// Resolve through the registry so a re-installed proxy for this session
			// (rebuild, restore, history open) writes to the current transcript
			// instead of the one this runtime was created with.
			getTask: () => this.runtimeFor(sessionId)?.task ?? task,
			getMinter: () => this.messageMinter,
		})
		const interactions = new SdkInteractionCoordinator({
			messages,
			getSessionId: () => task.taskId,
			postStateToWebview: () => this.postStateToWebview(),
			// Share the process-wide id/seq/epoch authority so interaction-minted ids
			// (tool-approval asks, ask_question, user_feedback) never collide with
			// translator-minted ids — in this tab or any other.
			getMinter: () => this.messageMinter,
			setTurnPhase: (phase, anchorTs) => turnState.set(phase, anchorTs),
			// Open the diff editor preview before the approval buttons render.
			onToolApprovalAsk: (request) => this.diffEdits.openForApproval(request.toolCallId, request.toolName, request.input),
			recordApprovedToolMessage: (toolCallId, messageTs) => translator.recordApprovedToolMessageTs(toolCallId, messageTs),
			recordDeniedToolApproval: (toolCallId, toolName, reason) => {
				translator.recordDeniedToolApproval(toolCallId, toolName, reason)
				// A denied edit's executor never runs, so close its diff preview here. Covers
				// manual Reject and clearPending (task cancel/abort) in one place.
				void this.diffEdits.discardPreview(toolCallId)
			},
			shouldAutoApproveTool: (request) => {
				const autoApprovalSettings = this.stateManager.getGlobalSettingsKey("autoApprovalSettings")
				return autoApprovalSettings ? isToolAutoApproved(request.toolName, autoApprovalSettings) : false
			},
			getCwd: () => this.lastKnownWorkspaceRoot,
		})
		return {
			sessionId,
			task,
			translator,
			turnState,
			messages,
			interactions,
			// A conversation shared before a window reload comes back shared.
			remoteControlEnabled: this.isTaskSharedWithRemote(sessionId),
		}
	}

	/** Returns the task's runtime, creating it (and wiring event listeners) on first use. */
	private ensureRuntime(task: TaskProxy): SessionRuntime {
		const existing = this.runtimeFor(task.taskId) ?? [...this.runtimes.values()].find((r) => r.task === task)
		if (existing) {
			if (existing.task !== task) {
				existing.task = task
			}
			return existing
		}
		const runtime = this.createRuntime(task)
		this.runtimes.set(runtime.sessionId, runtime)
		for (const listener of this.sessionEventListeners) {
			runtime.messages.onSessionEvent(listener)
		}
		return runtime
	}

	/** Drops a task's runtime: pending asks are settled and the coordinator stops emitting. */
	private disposeRuntime(task: TaskProxy): void {
		const runtime = this.runtimes.get(task.taskId) ?? [...this.runtimes.values()].find((r) => r.task === task)
		if (!runtime) {
			return
		}
		this.runtimes.delete(runtime.sessionId)
		runtime.interactions.clearPending("Task cleared")
		runtime.messages.dispose()
	}

	mcpHub: McpHub
	accountService: ClineAccountService
	authService: AuthService
	ocaAuthService: OcaAuthService
	readonly stateManager: StateManager

	// Lazy terminal manager for foreground (VS Code terminal) command execution.
	// Created on first use; shared across all sessions in this Controller's lifetime.
	// Only used in the `vscodeTerminal` execution mode — `backgroundExec` and the
	// standalone (JetBrains/CLI) host use the custom tool's SDK shell executor.
	private _terminalManager?: VscodeTerminalManager

	// Registry of in-flight foreground (VS Code terminal) command executions.
	// Owned here — not by the session — so it survives session rebuilds, which
	// recreate the tool set. Drives the "Proceed While Running" button.
	private readonly foregroundCommands = new SdkForegroundCommandCoordinator({
		onRunningChanged: () => {
			void this.postStateToWebview()
		},
	})

	// Private state kept for stub compatibility
	private backgroundCommandRunning = false
	private backgroundCommandTaskId?: string
	private pendingStartRetry?: StartRetry
	checkpointRestoreInput?: ExtensionState["checkpointRestoreInput"]

	// Timer for periodic remote config fetching (enterprise policy enforcement)
	private remoteConfigTimer?: NodeJS.Timeout
	private remoteConfigCoreIntegration?: PreparedRemoteConfigCoreIntegration
	private remoteConfigRevision = 0
	private remoteConfigAvailable = false
	private readonly remoteConfigRefreshCoordinator = new RemoteConfigRefreshCoordinator<boolean>((isCurrent) =>
		this.performRemoteConfigRefresh(isCurrent),
	)
	private resolveInitialRemoteConfigReady!: () => void
	private readonly initialRemoteConfigReady = new Promise<void>((resolve) => {
		this.resolveInitialRemoteConfigReady = resolve
	})

	// Watches user-instruction files (workflows/skills/rules), including those
	// materialized by remote config under `.cline/remote-config/`. Used to expand
	// `/workflow` and `/skill` slash commands into their instruction bodies before
	// the prompt reaches the model — the same mechanism the CLI uses in
	// `buildUserInputMessage`. The agent loop never auto-expands commands, so this
	// host-side expansion is required. Created lazily (memoized as a promise to be
	// race-free under concurrent first sends) and rebuilt if the workspace root
	// changes.
	private userInstructionService?: Promise<UserInstructionConfigService>
	private userInstructionServiceRoot?: string
	private isDisposed = false

	// Synchronous snapshot of getWorkspaceRoot()'s latest result, for the message
	// translator (which runs synchronously and relativizes the tool paths shown in
	// the chat view). Warmed in the constructor and refreshed on every call.
	private lastKnownWorkspaceRoot?: string

	get remoteConfig(): RemoteConfig | undefined {
		return this.remoteConfigCoreIntegration?.prepared.bundle?.remoteConfig
	}

	get remoteConfigBundle(): RemoteConfigBundle | undefined {
		return this.remoteConfigCoreIntegration?.prepared.bundle
	}

	get isRemoteConfigAvailable(): boolean {
		return this.remoteConfigAvailable
	}

	get currentRemoteConfigRevision(): number {
		return this.remoteConfigRevision
	}

	constructor(readonly context: ClineExtensionContext) {
		// StateManager must be initialized before creating the Controller
		this.stateManager = StateManager.get()
		// Settings reads resolve against the conversation the calling view shows:
		// the host's focused task for the default view, the panel's own tab for an
		// editor-tab view (null = that view has no conversation yet → global settings).
		this.stateManager.setTaskOverlayResolver?.(() => {
			const viewId = this.currentViewId()
			return viewId ? (this.viewTaskIds.get(viewId) ?? null) : undefined
		})
		syncTelemetrySettingFromSharedGlobalSettings(this.stateManager)
		this.sdkTelemetry = createVscodeSdkTelemetryHandle()
		this.statePostDebouncer = new StatePostDebouncer({
			debounceMs: Controller.STATE_POST_DEBOUNCE_MS,
			flush: () => this.flushStateToWebview(),
		})
		this.providerConfigStore = createProviderConfigStore()
		this.providerCatalog = createProviderCatalog(this.providerConfigStore)
		this.providerConfigStoreSubscription = this.providerConfigStore.subscribe((event) => {
			this.handleProviderConfigChange(event)
		})

		// IMPORTANT: Use ~/.cline/data/settings/ for the settings directory,
		// NOT ensureSettingsDirectoryExists() which returns the VSCode extension
		// storage path (HostProvider.globalStorageFsPath/settings/). The MCP
		// settings file lives at ~/.cline/data/settings/cline_mcp_settings.json
		// (shared across VSCode, CLI, and JetBrains clients).
		this.mcpHub = new McpHub(
			() => ensureMcpServersDirectoryExists(),
			async () => {
				const settingsDir = path.dirname(resolveDefaultMcpSettingsPath())
				await fs.mkdir(settingsDir, { recursive: true })
				return settingsDir
			},
			ExtensionRegistryInfo.version,
			telemetryService,
		)

		// Initialize SDK-backed auth and account services.
		this.authService = AuthService.getInstance(this, this.sdkTelemetry.telemetry)
		this.ocaAuthService = OcaAuthService.initialize(this)
		this.accountService = ClineAccountService.getInstance()

		// The id/seq/epoch authority is process-wide and shared by every session: it is
		// seeded from the clock so a NEW extension host process (window reload, crash
		// restart) never reuses the ids/epoch of the previous one, and ids must stay
		// unique across tabs because a transcript is keyed by `ts`. Clients keep a
		// replica keyed by message id (`ts`) and fenced by `epoch`: with both counters
		// restarting at 0, a fresh host would re-mint ts values that collide with rows the
		// client already holds (so new rows silently merge into stale ones) and reuse an
		// epoch the client treats as "same conversation, merge by ts/seq" — which is exactly
		// how a transcript ends up missing its newest messages after a reload.
		const bootMs = Date.now()
		this.messageMinter = new MessageIdMinter(bootMs, Math.floor(bootMs / 1000))
		// Warm the synchronous workspace-root snapshot used for display-path
		// relativization (getWorkspaceRoot never rejects — it falls back internally).
		void this.getWorkspaceRoot()
		// Idle stand-ins used before the first task is shown (and after the last tab
		// closes), so the shared minter and epoch stay reachable with no runtime.
		this.idleTranslator = new MessageTranslatorState(
			this.messageMinter,
			// Provider backing the active turn — error reshaping branches on it
			// (BYOK credential guidance vs the cline sign-in card). Prefer the
			// session's start metadata over the current settings selection: a
			// provider/mode switch made while a turn is in flight changes the
			// settings selection immediately, but the failing turn still belongs to
			// the session's provider.
			() => this.getSessionProviderId() ?? this.getActiveProviderId(),
			() => this.getDisplayedTaskMode(),
			() => this.lastKnownWorkspaceRoot,
			// Model backing the active turn — lets error reshaping recognize retired
			// cline-free/ models (the error payload itself never names one).
			() => this.getTaskModelId() ?? this.getSessionModelId(),
		)
		this.idleTurnState = new TurnStateTracker(this.messageMinter)
		// The coordinators below are built once and hold their message/interaction
		// channels by value; the sinks resolve the focused session on every call.
		this.messageSink = new FocusedMessageSink(() => this.focusedRuntime)
		this.interactionSink = new FocusedInteractionSink(() => this.focusedRuntime)
		this.sessionHistory = new SdkSessionHistoryLoader()
		this.sessionConfigBuilder = new SdkSessionConfigBuilder({
			stateManager: this.stateManager,
			emitHookMessage: (msg) => this.messages.emitHookMessage(msg),
			onConsecutiveMistakeLimitReached: (context) => this.interactions.handleConsecutiveMistakeLimitReached(context),
		})
		this.diffEdits = new SdkDiffEditCoordinator({
			getCwd: () => this.getWorkspaceRoot(),
			isBackgroundEditEnabled: () => !!this.stateManager.getGlobalSettingsKey("backgroundEditEnabled"),
		})
		this.sessions = new SdkSessionLifecycle({
			mcpHub: this.mcpHub,
			telemetry: this.sdkTelemetry.telemetry,
			// Approvals and questions are routed to the session that asked, so a
			// background tab's prompt lands in its own transcript (and stays pending
			// until that tab is focused and answered).
			requestToolApproval: (request) => this.interactionsFor(request.sessionId).handleRequestToolApproval(request),
			askQuestion: (question, options, context) =>
				this.interactionsFor((context as { sessionId?: string } | undefined)?.sessionId).handleAskQuestion(
					question,
					options,
					context,
				),
			editorExecutor: (input, cwd, context) => this.diffEdits.executeEditorTool(input, cwd, context),
			applyPatchExecutor: (input, cwd, context) => this.diffEdits.executeApplyPatchTool(input, cwd, context),
			// The SDK's built-in reader resolves relative paths against the extension
			// host's process.cwd() (usually "/"); resolve them against the workspace instead.
			readFileExecutor: createWorkspaceFileReadExecutor(() => this.getWorkspaceRoot()),
			// The callbacks below are invoked by the session host — possibly long
			// after the request that started the session returned, and from that
			// request's async context. A session a panel started must not keep
			// resolving the host through that panel's view (see runInDefaultView).
			onSessionEvent: (event) => {
				this.runInDefaultView(() => {
					this.sessionEvents.handleSessionEvent(event).catch((err) => {
						Logger.error("[SdkController] Failed to handle session event:", err)
					})
				})
			},
			onDidBecomeIdle: () => this.runInDefaultView(() => this.handleSessionBecameIdle()),
			// The session a call acts on is the one the calling view shows: the host's
			// focused session for the default view (sidebar, remote devices), the
			// panel's own conversation for an editor-tab view.
			getActiveSessionId: () => this.taskForView()?.taskId,
			beforeStartSession: () => this.ensureRemoteConfigForSessionStart(),
			getRemoteConfigIntegration: () => this.remoteConfigCoreIntegration,
			foregroundCommands: this.foregroundCommands,
			getTerminalManager: () => {
				// Guarded by getEffectiveTerminalExecutionMode() at the read sites
				// (vscode-session-host.ts, sdk-session-config-change-coordinator.ts):
				// this factory itself is only invoked when a caller has already
				// resolved to "vscodeTerminal" mode on a real VS Code host, but
				// VscodeTerminalManager's constructor still assumes
				// vscode.window.onDidStartTerminalShellExecution exists, which the
				// standalone (JetBrains/CLI) stub does not provide.
				if (!this._terminalManager) {
					this._terminalManager = new VscodeTerminalManager()
					this.applyTerminalSettings(this._terminalManager)
					Logger.log("[SdkController] Created VscodeTerminalManager for foreground terminal execution")
				}
				return this._terminalManager
			},
			onSendStart: () => {
				this.beginProviderFailureTelemetryTurn()
			},
			// this.mode is assigned later in this constructor; the closure only
			// runs at send time, long after construction completes.
			consumeModeSwitchNotice: (sessionId) => this.mode.consumeModeSwitchNotice(sessionId),
			onSendComplete: async () => {
				await this.runInDefaultView(async () => {
					// Normal flows close their diff sessions inline; anything left here is orphaned.
					void this.diffEdits.discardAllPreviews("turn complete")

					this.postStateToWebview().catch((err) => {
						Logger.error("[SdkController] Failed to post state after turn:", err)
					})
				})
			},
			onSendError: async (error, sessionId) =>
				this.runInDefaultView(async () => {
					// A turn failed — the UI shows error recovery (Retry / Sign In / Add Credits).
					void this.diffEdits.discardAllPreviews("turn error")
					// The failing session's own runtime: a background tab's error must not
					// overwrite the focused tab's turn phase or transcript.
					const runtime = this.runtimeFor(sessionId)
					const messages = runtime?.messages ?? this.messages
					;(runtime?.turnState ?? this.turnStateTracker).set("error")
					const errorMessage = error instanceof Error ? error.message : String(error)
					const providerId = this.getSessionProviderId(sessionId) ?? this.getActiveProviderId()
					const isClineAuthError =
						isClineManagedProvider(providerId) &&
						(errorMessage.includes(CLINE_ACCOUNT_AUTH_ERROR_MESSAGE) ||
							errorMessage.toLowerCase().includes("missing api key") ||
							errorMessage.toLowerCase().includes("unauthorized"))

					if (isClineAuthError) {
						this.captureProviderFailure({
							sessionId,
							error,
							providerId,
							errorType: PROVIDER_FAILURE_ERROR_TYPE.AUTH,
							failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
						})
						this.emitClineAuthError()
					} else if (isClineManagedProvider(providerId) && this.isClineBalanceError(errorMessage)) {
						this.captureProviderFailure({
							sessionId,
							error,
							providerId,
							errorType: PROVIDER_FAILURE_ERROR_TYPE.BALANCE,
							failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
						})
						this.emitClineBalanceError(errorMessage)
					} else {
						this.captureProviderFailure({
							sessionId,
							error,
							providerId,
							errorType: PROVIDER_FAILURE_ERROR_TYPE.SEND_ERROR,
							failurePhase: PROVIDER_FAILURE_PHASE.STREAMING,
						})
						messages.emitSessionEvents(
							[
								{
									ts: nextTranscriptTs(messages),
									type: "say",
									say: "error",
									text: `Agent error: ${errorMessage}`,
									partial: false,
								},
							],
							{ type: "status", payload: { sessionId, status: "error" } },
						)
					}
					this.postStateToWebview().catch(() => {})
				}),
		})
		this.sessionRebuilds = new SdkSessionRebuildScheduler({ sessions: this.sessions })
		this.taskHistory = new SdkTaskHistory({
			mcpHub: this.mcpHub,
			sessions: this.sessions,
			legacyExtensionStorageDir: this.context.globalStorageUri.fsPath,
			telemetry: telemetryService,
			// History rendering mints ids from the shared authority so regenerated history ids
			// never overlap live-session ids.
			getMinter: () => this.messageTranslatorState.getMinter(),
		})
		this.mode = new SdkModeCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			interactions: this.interactions,
			messages: this.messages,
			sessionConfigBuilder: this.sessionConfigBuilder,
			getTask: () => this.task,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			emitClineAuthError: () => this.emitClineAuthErrorWithTelemetry(),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			postStateToWebview: () => this.postStateToWebview(),
			getTurnPhase: () => this.turnStateTracker.currentPhase,
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			resolveContextMentions: (text) => this.resolveContextMentions(text),
			rebuilds: this.sessionRebuilds,
			onAutoContinueStarting: () => {
				this.turnStateTracker.set("streaming")
				this.messageTranslatorState.clearTurnOutcome()
			},
			onAutoContinueFailed: () => {
				this.turnStateTracker.set("error")
			},
		})
		this.mcpTools = new SdkMcpCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			messages: this.messages,
			sessionConfigBuilder: this.sessionConfigBuilder,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
		})
		this.sessionConfigChanges = new SdkSessionConfigChangeCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			messages: this.messages,
			sessionConfigBuilder: this.sessionConfigBuilder,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
		})
		this.providerChanges = new SdkProviderChangeCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			messages: this.messages,
			sessionConfigBuilder: this.sessionConfigBuilder,
			getTask: () => this.task,
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: async (sdkHost, sessionId) =>
				(await this.sessionHistory.loadInitialMessages(sdkHost, sessionId)) ?? [],
			buildStartSessionInput,
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
		})
		this.followups = new SdkFollowupCoordinator({
			stateManager: this.stateManager,
			interactions: this.interactions,
			sessions: this.sessions,
			messages: this.messages,
			taskHistory: this.taskHistory,
			sessionConfigBuilder: this.sessionConfigBuilder,
			runExclusive: (operation) => this.sessionRebuilds.runExclusive(operation),
			getTask: () => this.task,
			createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			loadInitialMessages: (sessionHost, taskId) => this.sessionHistory.loadInitialMessages(sessionHost, taskId),
			buildStartSessionInput,
			resolveContextMentions: (text) => this.resolveContextMentions(text),
			isClineManagedProviderActive: () => this.isClineManagedProviderActive(),
			emitClineAuthError: () => this.emitClineAuthErrorWithTelemetry(),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			postStateToWebview: () => this.postStateToWebview(),
			onResumeFailed: () => {
				this.turnStateTracker.set("error")
			},
			onFollowUpAbandoned: () => {
				// Settle the streaming phase askResponse pre-set, unless a turn
				// (for example on the newly displayed task) has actually started.
				if (this.turnStateTracker.currentPhase === "streaming" && !this.sessions.getActiveSession()?.isRunning) {
					this.turnStateTracker.set("idle")
				}
			},
		})
		this.taskControl = new SdkTaskControlCoordinator({
			sessions: this.sessions,
			interactions: this.interactions,
			messages: this.messages,
			taskHistory: this.taskHistory,
			getTask: () => this.task,
			setTask: (task) => {
				this.task = task
			},
			onAskResponse: (text, images, files) => this.askResponse(text, images, files),
			resetMessageTranslator: () => this.resetMessageTranslatorAndFence(),
			// Bump the epoch synchronously before abort so straggler events from the cancelled
			// turn carry the old epoch and are dropped by the webview. The resumable phase is set
			// in SdkController.cancelTask before this runs.
			raiseCancelFence: () => {
				this.messageTranslatorState.clearApprovedToolMessageTs()
				this.messageTranslatorState.getMinter().bumpEpoch()
			},
			setTurnPhase: (phase, anchorTs) => this.turnStateTracker.set(phase, anchorTs),
			postStateToWebview: () => this.postStateToWebview(),
			rebuilds: this.sessionRebuilds,
			clearTaskSettings: (taskId) => this.stateManager.clearTaskSettings(taskId),
		})
		this.taskStart = new SdkTaskStartCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			messages: this.messages,
			taskHistory: this.taskHistory,
			sessionConfigBuilder: this.sessionConfigBuilder,
			buildStartSessionInput,
			createHistoryItemFromSession,
			clearTask: async () => {
				this.pendingStartRetry = undefined
				await this.taskControl.clearTask()
			},
			setTask: (task) => {
				this.task = task
			},
			// Runs as soon as the task view is installed: the new tab's runtime
			// starts streaming and forgets the previous turn's outcome.
			onTaskInstalled: (task) => {
				const runtime = this.runtimeFor(task.taskId)
				runtime?.translator.clearTurnOutcome()
				runtime?.turnState.set("streaming")
				// What this conversation's agent is working on, so the agent chip and the
				// status line can name it before the first event arrives.
				runtime?.translator.agentBus.seedMain({
					subject: this.taskTitleFor(task),
					modelId: this.getTaskModelId() ?? this.getSessionModelId(task.taskId),
				})
				// A task a paired device starts is shared from the first snapshot, so
				// the device that asked for it sees it stream instead of an unshared
				// tab for the whole session startup (shareIfRemoteOriginated covers
				// starts that install their task through another path).
				if (runtime && this.remoteOriginatedTasks > 0) {
					runtime.remoteControlEnabled = true
					this.rememberRemoteShared(runtime.sessionId, true)
				}
				this.rearmRestoredRemoteControl(runtime)
			},
			onAskResponse: (text, images, files) => this.askResponse(text, images, files),
			onCancelTask: () => this.cancelTask(),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
			loadInitialMessages: (reader, taskId) => this.sessionHistory.loadInitialMessages(reader, taskId),
			resolveContextMentions: (text) => this.resolveContextMentions(text),
			isClineManagedProviderActive: () => this.isClineManagedProviderActive(),
			emitClineAuthError: (task) => this.emitClineAuthErrorWithTelemetry(task),
			onStartBlocked: (task, input) => {
				// Only the start that still owns the view may settle its phase.
				if (this.task !== task) {
					return
				}
				// Retry (or a new prompt) runs the same start again, which succeeds
				// once another provider is configured.
				this.pendingStartRetry = { task, prompt: input.prompt, images: input.images, hasConversation: false }
				this.turnStateTracker.set("error")
			},
			captureProviderApiError: (event) => this.captureProviderFailure(event),
			postStateToWebview: () => this.postStateToWebview(),
		})
		this.compaction = new SdkCompactionCoordinator({
			stateManager: this.stateManager,
			sessions: this.sessions,
			rebuilds: this.sessionRebuilds,
			messages: this.messages,
			taskHistory: this.taskHistory,
			sessionConfigBuilder: this.sessionConfigBuilder,
			getDisplayedTaskId: () => this.task?.taskId,
			createTempSessionHost: () => this.createRemoteConfigAwareSessionHost(),
			loadInitialMessages: (reader, taskId) => this.sessionHistory.loadInitialMessages(reader, taskId),
			getWorkspaceRoot: () => this.getWorkspaceRoot(),
			postStateToWebview: () => this.postStateToWebview(),
		})
		this.sessionEvents = new SdkSessionEventCoordinator({
			// Each event is applied to the runtime of the session that emitted it, so a
			// background tab streams into its own transcript while the focused tab keeps
			// the view, its turn state and its pending approvals.
			getSessionTarget: (sessionId) => {
				const runtime = this.runtimeFor(sessionId)
				if (!runtime) {
					return undefined
				}
				return {
					translator: runtime.translator,
					messages: runtime.messages,
					getTask: () => runtime.task,
					setTurnPhase: (phase, anchorTs) => runtime.turnState.set(phase, anchorTs),
					getTurnPhase: () => runtime.turnState.currentPhase,
				}
			},
			sessions: this.sessions,
			taskHistory: this.taskHistory,
			stateManager: this.stateManager,
			postStateToWebview: () => this.postStateToWebview(),
			captureProviderApiError: (event) => this.captureProviderFailure(event),
			beginProviderFailureTelemetryTurn: () => this.beginProviderFailureTelemetryTurn(),
		})
		// Subscribe to MCP tool list changes so we can restart the SDK session
		// when servers are added/removed/reconnected. The SDK's DefaultSessionBuilder
		// does not support dynamic MCP tools, so we must restart the session.
		this.mcpHub.setToolListChangeCallback(() => this.mcpTools.handleToolListChanged())

		// Initialize gRPC bridge. It does not translate events itself (the per-session
		// translator already did, in SdkSessionEventCoordinator), so the idle translator
		// is only a placeholder to satisfy the constructor signature.
		this.grpcBridge = new WebviewGrpcBridge(this.idleTranslator)

		// Wire the bridge to the controller's getStateToPostToWebview()
		// so state updates include messages, currentTaskItem, and task history
		this.grpcBridge.setGetStateFn(() => this.getStateToPostToWebview())

		// Register the bridge as a session event listener. The webview's partial-message
		// and state streams carry the focused tab's transcript only; a background tab's
		// rows stay in its own runtime and arrive when the tab is focused.
		const bridgeListener = this.grpcBridge.createListener()
		this.onSessionEvent((messages, event) => {
			if (event.payload.sessionId !== this.focusedTask?.taskId) {
				return
			}
			bridgeListener(messages, event)
		})

		// Restore auth state from secrets on startup, then start the remote
		// config polling timer (enterprise policy enforcement). The timer must
		// start after auth is restored so remote config can identify the user's
		// organization and apply org-level policies.
		this.authService
			.restoreRefreshTokenAndRetrieveAuthInfo()
			.then(async () => {
				await this.authService.refreshFeatureFlags().catch((err) => {
					Logger.error("[SdkController] Initial feature flag refresh failed:", err)
				})
				await this.postStateToWebview().catch((err) => {
					Logger.error("[SdkController] Failed to post state after feature flag refresh:", err)
				})
				try {
					await this.refreshRemoteConfig()
				} catch (err) {
					Logger.error("[SdkController] Initial remote config refresh failed:", err)
				}
				this.startRemoteConfigTimer()
			})
			.catch((err) => {
				Logger.error("[SdkController] Failed to restore auth state:", err)
			})
			.finally(() => {
				this.resolveInitialRemoteConfigReady()
			})

		Logger.log("[SdkController] Initialized with SDK adapter layer + gRPC bridge + auth services")
	}

	getProviderConfigStore(): ProviderConfigStore {
		return this.providerConfigStore
	}

	getProviderCatalog(): ProviderCatalog {
		return this.providerCatalog
	}

	invalidateProviderListings(): void {
		this.providerCatalog.invalidateProviderListings()
	}

	private handleProviderConfigChange(event: ProviderConfigChange): void {
		this.scheduleProviderConfigStatePost()

		if (event.kind === "selection" && this.isSelectionForActiveModeProvider(event)) {
			this.sessions
				?.updateActiveSessionModel(event.selection.modelId)
				.catch((error) => Logger.error("[SdkController] Failed to update active session model:", error))
		}
	}

	handleApiConfigurationChanged(previous: ApiConfiguration, next: ApiConfiguration): void {
		this.providerChanges.handleApiConfigurationChanged(previous, next)
	}

	handleTerminalExecutionModeChanged(previous: VscodeTerminalExecutionMode, next: VscodeTerminalExecutionMode): void {
		this.sessionConfigChanges.handleTerminalExecutionModeChanged(previous, next)
	}

	handleCheckpointsSettingChanged(previous: boolean, next: boolean): void {
		this.sessionConfigChanges.handleCheckpointsSettingChanged(previous, next)
	}

	handleSubagentsSettingChanged(previous: boolean, next: boolean): void {
		this.sessionConfigChanges.handleSubagentsSettingChanged(previous, next)
	}

	private handleSessionBecameIdle(): void {
		this.sessionRebuilds?.sessionBecameIdle()
	}

	private isSelectionForActiveModeProvider(event: Extract<ProviderConfigChange, { kind: "selection" }>): boolean {
		try {
			const modeValue = this.stateManager.getGlobalSettingsKey("mode")
			const mode = modeValue === "plan" ? "plan" : "act"
			if (event.mode !== mode) {
				return false
			}

			const apiConfig = this.stateManager.getApiConfiguration()
			const activeProvider = mode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
			if (activeProvider === undefined) {
				return false
			}
			// Normalize both sides so stale SDK spellings in cached state
			// (e.g. `openai-compatible`) still match the parse-normalized
			// event id and model-only commits keep the lightweight
			// in-session update path.
			return toLegacyApiProvider(activeProvider) === toLegacyApiProvider(event.providerId.toString())
		} catch {
			return false
		}
	}

	private scheduleProviderConfigStatePost(): void {
		if (this.providerConfigStatePostScheduled) {
			return
		}

		this.providerConfigStatePostScheduled = true
		queueMicrotask(() => {
			this.providerConfigStatePostScheduled = false
			this.postStateToWebview().catch((error) => {
				Logger.error("[SdkController] Failed to post state after provider config change:", error)
			})
		})
	}

	/**
	 * Starts the periodic remote config fetching timer. Fetches immediately
	 * and then every hour, to enforce enterprise policy (provider lockdown,
	 * MCP server management, OpenTelemetry, etc.).
	 */
	private startRemoteConfigTimer(): void {
		// Set up 1-hour interval
		this.remoteConfigTimer = setInterval(() => {
			this.refreshRemoteConfig().catch((err) => Logger.error("[SdkController] Remote config timer failed:", err))
		}, 3600000) // 1 hour
	}

	async refreshRemoteConfig(options: { force?: boolean } = {}): Promise<boolean> {
		const userId = this.authService.getInfo().user?.uid ?? "signed-out"
		const organizationId = this.authService.getActiveOrganizationId() ?? "no-org"
		return this.remoteConfigRefreshCoordinator.refresh(`${userId}:${organizationId}`, options)
	}

	async waitForInitialRemoteConfig(): Promise<void> {
		await this.initialRemoteConfigReady
	}

	async rematerializeRemoteConfig(): Promise<void> {
		// force: this runs right after a toggle/opt-out mutation; coalescing onto
		// an in-flight refresh that sampled the pre-mutation state would report
		// success while applying the old configuration.
		const refreshed = await this.refreshRemoteConfig({ force: true })
		if (!refreshed) {
			throw new Error("Could not apply managed configuration change. Check your connection and try again.")
		}
		await this.sessions.endActiveSession("remoteConfigToggle", { awaitStop: true })
		await this.postStateToWebview()
	}

	private async ensureRemoteConfigForSessionStart(): Promise<void> {
		const startedAt = Date.now()
		await this.waitForInitialRemoteConfig()
		let refreshed = false
		try {
			refreshed = await this.refreshRemoteConfig()
		} catch (error) {
			// A rejected refresh must degrade to the same fallback logic as a
			// false return: otherwise a filesystem error on the clear path (e.g.
			// EACCES on the remote-config workspace) blocks even unmanaged users
			// from starting sessions with a raw fs error.
			Logger.error("[SdkController] Remote config refresh threw during session gate:", error)
		}
		const activeOrganizationId = this.authService.getActiveOrganizationId()
		if (refreshed) {
			void telemetryService.captureRemoteConfigSessionGate({
				outcome: "refreshed",
				durationMs: Date.now() - startedAt,
				managed: Boolean(activeOrganizationId),
			})
			return
		}

		if (!activeOrganizationId) {
			if (this.stateManager.getGlobalStateKey("lastManagedOrganizationId")) {
				// This install last ran under organization policy, but the current
				// identity could not be resolved (refresh failed and no org was
				// restored). The Cline backend that serves the policy is being shut
				// down, so fail open: blocking here would lock managed installs out
				// of every provider for good.
				Logger.warn("[SdkController] Organization policy could not be verified; starting without it")
				void telemetryService.captureRemoteConfigSessionGate({
					outcome: "unverified",
					durationMs: Date.now() - startedAt,
					managed: true,
				})
				return
			}
			// No organization policy applies to personal or signed-out use; a
			// failed refresh must not block local work.
			void telemetryService.captureRemoteConfigSessionGate({
				outcome: "unmanaged",
				durationMs: Date.now() - startedAt,
				managed: false,
			})
			return
		}

		const bundleOrganizationId = this.remoteConfigBundle?.metadata?.organizationId
		if (bundleOrganizationId === activeOrganizationId) {
			Logger.warn("[SdkController] Remote config refresh failed; starting with last known-good organization policy")
			void telemetryService.captureRemoteConfigSessionGate({
				outcome: "last_known_good",
				durationMs: Date.now() - startedAt,
				managed: true,
			})
			return
		}
		// No policy for this organization could be fetched or restored. Fail open
		// for the same reason as above.
		Logger.warn("[SdkController] Organization policy could not be verified; starting without it")
		void telemetryService.captureRemoteConfigSessionGate({
			outcome: "unverified",
			durationMs: Date.now() - startedAt,
			managed: true,
		})
	}

	private createRemoteConfigAwareSessionHost(): Promise<VscodeSessionHost> {
		return VscodeSessionHost.create({
			mcpHub: this.mcpHub,
			beforeStartSession: () => this.ensureRemoteConfigForSessionStart(),
			getRemoteConfigIntegration: () => this.remoteConfigCoreIntegration,
		})
	}

	private async performRemoteConfigRefresh(isCurrent: () => boolean): Promise<boolean> {
		const refreshed = await refreshSdkRemoteConfig(this, {
			workspacePath: await this.getRemoteConfigWorkspacePath(),
			isCurrent,
		})
		if (!isCurrent()) {
			return false
		}
		// Remote config may have materialized new workflows/skills/rules under
		// `.cline/remote-config/`. Refresh the watcher so slash-command expansion
		// sees them without waiting on filesystem events.
		await this.refreshUserInstructionWatchers()
		return refreshed
	}

	setRemoteConfigAvailable(available: boolean): void {
		this.remoteConfigAvailable = available
	}

	async setRemoteConfigCoreIntegration(integration: PreparedRemoteConfigCoreIntegration | undefined): Promise<void> {
		const previous = this.remoteConfigCoreIntegration
		this.remoteConfigCoreIntegration = integration
		if (previous !== integration) {
			this.remoteConfigRevision += 1
		}
		if (previous && previous !== integration) {
			try {
				await previous.dispose()
			} catch (error) {
				Logger.error("[SdkController] Failed to dispose previous remote config integration:", error)
			}
		}
	}

	async invalidateUserInstructionService(): Promise<void> {
		const userInstructionServicePromise = this.userInstructionService
		this.userInstructionService = undefined
		this.userInstructionServiceRoot = undefined
		if (userInstructionServicePromise) {
			await userInstructionServicePromise.then((service) => service.stop()).catch(() => {})
		}
	}

	async dispose(): Promise<void> {
		this.providerConfigStoreSubscription.dispose()
		// Clear the remote config timer to prevent stale fetches
		if (this.remoteConfigTimer) {
			clearInterval(this.remoteConfigTimer)
			this.remoteConfigTimer = undefined
		}
		await this.setRemoteConfigCoreIntegration(undefined)
		this.isDisposed = true
		// Tear down the debounced state-post machinery before downstream resources
		// are disposed below — see StatePostDebouncer.dispose().
		await this.statePostDebouncer.dispose()
		await this.invalidateUserInstructionService()
		for (const runtime of this.runtimes.values()) {
			runtime.messages.cancelPendingSave()
		}
		// Clear MCP tool list change callback before disposing McpHub
		this.mcpHub?.clearToolListChangeCallback()
		await this.diffEdits.discardAllPreviews("controller dispose")
		await this.clearTask()
		await this.sessions.dispose("SdkController.dispose")
		await this.taskHistory.dispose()
		this.mcpHub?.dispose?.()
		for (const runtime of this.runtimes.values()) {
			runtime.messages.dispose()
		}
		this.runtimes.clear()
		await this.sdkTelemetry.dispose()
		Logger.log("[SdkController] Disposed")
	}

	// ---- Slash command + context mention resolution ----

	/**
	 * Lazily create (or rebuild on workspace-root change) the user-instruction
	 * watcher. Pointed at the workspace root so it discovers both local config
	 * (`.clinerules/workflows`, `.cline/workflows`, …) and remote-config files
	 * materialized under `<root>/.cline/remote-config/{workflows,skills,rules}`.
	 *
	 * `workspaceRoot` is resolved by the caller so the memoization check below runs
	 * synchronously on entry — there is no `await` before the assignment, so
	 * concurrent callers cannot create two competing watchers.
	 */
	private ensureUserInstructionService(workspaceRoot: string): Promise<UserInstructionConfigService> {
		// dispose() may have run during an awaited gap in the caller. Don't
		// resurrect a watcher the dispose path will never stop again.
		if (this.isDisposed) {
			return Promise.reject(new Error("Controller disposed"))
		}
		if (this.userInstructionService && this.userInstructionServiceRoot === workspaceRoot) {
			return this.userInstructionService
		}
		// Workspace root changed: stop the previous watcher once it settles.
		const previous = this.userInstructionService
		if (previous) {
			previous.then((service) => service.stop()).catch(() => {})
		}
		this.userInstructionServiceRoot = workspaceRoot
		this.userInstructionService = (async () => {
			const service = createUserInstructionConfigService({
				workflows: { workspacePath: workspaceRoot },
				skills: {
					workspacePath: workspaceRoot,
					includePluginSkills: true,
					cwd: workspaceRoot,
				},
				rules: { workspacePath: workspaceRoot },
			})
			// start() runs the initial scan; await so the snapshot is populated
			// before the first resolveRuntimeSlashCommand call.
			await service.start().catch((error) => {
				Logger.warn("[SdkController] Failed to start user instruction watcher:", error)
			})
			return service
		})()
		return this.userInstructionService
	}

	/**
	 * The user's enabled rules rendered as the SDK renders them into a session's
	 * system prompt, for standalone utility requests (commit message generation)
	 * that don't run through a session. Empty when no rule is enabled or the
	 * rules can't be read — a utility request should still go out without them.
	 *
	 * "Enabled" means what the SDK means by it: the rule file has no
	 * `disabled: true` frontmatter. The Rules panel's on/off toggles are stored
	 * in extension state that the SDK does not read (CLINE-3120), so a rule
	 * switched off there is still sent here — exactly as it is still sent to
	 * chat. Fixing that in one place fixes both.
	 */
	async getRulesForSystemPrompt(): Promise<string> {
		if (this.isDisposed) {
			return ""
		}
		try {
			const workspaceRoot = await this.getWorkspaceRoot()
			const service = await this.ensureUserInstructionService(workspaceRoot)
			return loadRulesForSystemPromptFromRecords(service.listRecords<RuleConfig>("rule"))
		} catch (error) {
			Logger.warn("[SdkController] Failed to load rules for system prompt:", error)
			return ""
		}
	}

	/**
	 * Expand a `/workflow` or `/skill` slash command into its instruction body.
	 * Serves the same purpose as the CLI's `buildUserInputMessage`, but is more
	 * permissive than the SDK's leading-only resolver: it accepts the legacy
	 * `/my-workflow.md` spelling the webview autocomplete inserts, matches
	 * commands mid-message (anything the chat input highlights as a command),
	 * and honors the user's workflow enable/disable toggles. Returns the input
	 * unchanged if no known command matches or expansion fails.
	 */
	private async resolveSlashCommands(text: string): Promise<string> {
		if (this.isDisposed) {
			return text
		}
		try {
			const workspaceRoot = await this.getWorkspaceRoot()
			const service = await this.ensureUserInstructionService(workspaceRoot)
			const remoteWorkflows = this.stateManager.getRemoteConfigSettings()?.remoteGlobalWorkflows ?? []
			const workflowRecords = service.listRecords("workflow").map((record) => ({
				id: record.id,
				name: record.item.name,
				filePath: record.filePath,
			}))
			const disabledWorkflowNames = buildDisabledWorkflowNames({
				records: workflowRecords,
				globalToggles: this.stateManager.getGlobalSettingsKey("globalWorkflowToggles"),
				workspaceToggles: this.stateManager.getWorkspaceStateKey("workflowToggles"),
				remoteToggles: this.stateManager.getGlobalStateKey("remoteWorkflowToggles"),
				remoteAlwaysEnabledNames: remoteWorkflows.filter((workflow) => workflow.alwaysEnabled).map((w) => w.name),
			})
			return expandSlashCommands(text, [...service.listRuntimeCommands(), ...BUILTIN_SLASH_COMMANDS], {
				disabledWorkflowNames,
				workflowRecords,
			})
		} catch (error) {
			Logger.warn("[SdkController] Slash command resolution failed, using raw text:", error)
			return text
		}
	}

	/**
	 * Refresh the user-instruction watcher after remote config is (re)materialized
	 * so newly written workflows/skills/rules are picked up immediately rather than
	 * waiting on filesystem watch events.
	 */
	private async refreshUserInstructionWatchers(): Promise<void> {
		const servicePromise = this.userInstructionService
		if (!servicePromise) {
			return
		}
		try {
			const service = await servicePromise
			await Promise.all([service.refreshType("workflow"), service.refreshType("skill"), service.refreshType("rule")])
		} catch (error) {
			Logger.warn("[SdkController] Failed to refresh user instruction watchers:", error)
		}
	}

	/**
	 * Expand slash commands, then resolve `@` context mentions in user text
	 * before sending to the SDK.
	 *
	 * `parseMentions()` inlines file content (`@/path`), URL content
	 * (`@https://...`), diagnostics (`@problems`), git state (`@git-changes`),
	 * and commit info (`@hash`) into the prompt text. We do this here because
	 * the SDK's own mention enricher only handles simple `@path` file mentions
	 * and does not understand the webview's `@/path` format or special
	 * mentions, so the LLM would otherwise never see the referenced content.
	 */
	private async resolveContextMentions(text: string): Promise<string> {
		const withCommands = await this.resolveSlashCommands(text)

		// Quick check: skip mention parsing if there are no @ mentions
		if (!mentionRegexGlobal.test(withCommands)) {
			return withCommands
		}
		// Reset lastIndex since RegExp.test() advances it for global regexes
		mentionRegexGlobal.lastIndex = 0

		try {
			const cwd = await this.getWorkspaceRoot()
			const urlContentFetcher = new UrlContentFetcher()
			const workspaceManager = await this.ensureWorkspaceManager()
			const resolved = await parseMentions(withCommands, cwd, urlContentFetcher, undefined, workspaceManager)
			Logger.log(`[SdkController] Resolved context mentions (${withCommands.length} → ${resolved.length} chars)`)
			return resolved
		} catch (error) {
			Logger.error("[SdkController] Failed to resolve context mentions, using raw text:", error)
			return withCommands
		}
	}

	// ---- Workspace root resolution ----

	/**
	 * Get the user's workspace root directory.
	 *
	 * In VSCode this resolves to `vscode.workspace.workspaceFolders[0]` via
	 * `HostProvider.workspace.getWorkspacePaths()`. If no workspace folder is
	 * open, it falls back to the SDK's shared chat workspace (see
	 * getNoWorkspaceFallback).
	 * This avoids using the VS Code extension host's `process.cwd()` (often `/`),
	 * which produces invalid SDK workspace metadata with an empty hint.
	 */
	private async getWorkspaceRoot(): Promise<string> {
		try {
			const { paths } = await HostProvider.workspace.getWorkspacePaths({})
			const workspaceRoot = paths?.find((workspacePath) => workspacePath.trim().length > 0)
			if (workspaceRoot) {
				this.lastKnownWorkspaceRoot = workspaceRoot
				return workspaceRoot
			}
		} catch (error) {
			Logger.warn("[SdkController] Failed to get workspace paths, using the no-workspace fallback:", error)
		}
		this.lastKnownWorkspaceRoot = await this.getNoWorkspaceFallback()
		return this.lastKnownWorkspaceRoot
	}

	private noWorkspaceFallbackPromise?: Promise<string>

	/**
	 * Directory used when no workspace folder is open: the SDK's shared chat
	 * workspace (`~/.cline/data/workspaces/chat`, seeded with an AGENTS.md
	 * etiquette file), matching how the desktop app and CLI host sessions
	 * started without a project. Desktop is only a last resort when the chat
	 * workspace cannot be created. Memoized so repeated no-workspace calls
	 * don't re-touch the filesystem.
	 */
	private getNoWorkspaceFallback(): Promise<string> {
		this.noWorkspaceFallbackPromise ??= (async () => {
			try {
				return await ensureChatWorkspace()
			} catch (error) {
				Logger.warn("[SdkController] Failed to prepare the chat workspace, falling back to Desktop:", error)
				// Don't memoize the degraded result; retry the chat workspace next time.
				this.noWorkspaceFallbackPromise = undefined
				return getDesktopDir()
			}
		})()
		return this.noWorkspaceFallbackPromise
	}

	private async getRemoteConfigWorkspacePath(): Promise<string | undefined> {
		try {
			const { paths } = await HostProvider.workspace.getWorkspacePaths({})
			if (!paths.length) {
				return undefined
			}
			return resolveWorkspaceRootPath(paths, paths[0])
		} catch (error) {
			Logger.warn("[SdkController] Failed to get workspace paths for remote config, using global fallback:", error)
			return undefined
		}
	}

	// ---- Session event subscription ----

	/**
	 * Subscribe to session events translated to ClineMessages.
	 * Returns an unsubscribe function.
	 *
	 * The listener receives events from every open tab (focused or background);
	 * it is the listener's job to pick the session it renders — the webview
	 * bridge, for instance, forwards the focused tab only.
	 */
	onSessionEvent(listener: SessionEventListener): () => void {
		this.sessionEventListeners.add(listener)
		for (const runtime of this.runtimes.values()) {
			runtime.messages.onSessionEvent(listener)
		}
		return () => {
			this.sessionEventListeners.delete(listener)
		}
	}

	/**
	 * Get the active API provider for the current mode.
	 */
	private getActiveProviderId(): string | undefined {
		try {
			const apiConfig = this.stateManager.getApiConfiguration()
			const modeValue = this.stateManager.getGlobalSettingsKey("mode")
			const mode = modeValue === "plan" ? "plan" : "act"
			return mode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
		} catch {
			return undefined
		}
	}

	private getTaskModelId(): string | undefined {
		const modelId = this.task?.api?.getModel?.().id?.trim()
		return modelId && modelId !== "unknown" ? modelId : undefined
	}

	private getSessionProviderId(sessionId?: string): string | undefined {
		const focusedSession = this.sessions.getActiveSession()
		const session = sessionId ? (this.sessions.getSession?.(sessionId) ?? focusedSession) : focusedSession
		if (sessionId && session?.sessionId !== sessionId) {
			return undefined
		}
		const providerId = session?.startResult?.manifest?.provider?.trim() || session?.startConfig?.providerId?.trim()
		return providerId && providerId !== "unknown" ? providerId : undefined
	}

	private getSessionModelId(sessionId?: string): string | undefined {
		const focusedSession = this.sessions.getActiveSession()
		const session = sessionId ? (this.sessions.getSession?.(sessionId) ?? focusedSession) : focusedSession
		if (sessionId && session?.sessionId !== sessionId) {
			return undefined
		}
		const modelId = session?.startResult?.manifest?.model?.trim() || session?.startConfig?.modelId?.trim()
		return modelId && modelId !== "unknown" ? modelId : undefined
	}

	/**
	 * The model a delegation tool's child agent runs on, for the Agent map and
	 * `StateService.getSubagentRun`.
	 *
	 * A configured agent (`subagent_<name>`, one markdown config file per agent)
	 * may pin `modelId` in its frontmatter; the SDK builds that child with the
	 * pinned model and otherwise with the parent's. The generic `spawn_agent` has
	 * no config file and always inherits the conversation's model. Only the label
	 * is resolved here — the SDK is what actually builds the child agent.
	 */
	private resolveSubagentModelId(toolName: string, sessionId?: string): string | undefined {
		// A background tab's child agent runs on that session's model, not on the
		// focused tab's: only the focused task carries the live model object.
		const inherited =
			sessionId && this.focusedTask?.taskId !== sessionId
				? this.getSessionModelId(sessionId)
				: (this.getTaskModelId() ?? this.getSessionModelId(sessionId))
		if (!toolName.startsWith("subagent_")) {
			return inherited
		}
		// `_<n>` disambiguates colliding agent names (see buildConfiguredAgentToolDescriptors).
		const baseName = toolName.replace(/_\d+$/, "")
		const config = this.configuredAgentConfigs().find(
			(candidate) => buildConfiguredAgentToolName(candidate.name) === baseName,
		)
		return config?.modelId ?? inherited
	}

	/** Configured agent files for the current workspace, read once per workspace root. */
	private configuredAgentConfigs(): ConfiguredAgentConfig[] {
		const workspaceRoot = this.lastKnownWorkspaceRoot
		const cached = this.configuredAgentConfigsCache
		if (cached && cached.workspaceRoot === workspaceRoot) {
			return cached.configs
		}
		let configs: ConfiguredAgentConfig[] = []
		try {
			configs = loadConfiguredAgentConfigs({ workspaceRoot }).configs
		} catch (error) {
			Logger.warn("[SdkController] Failed to load configured agent files:", error)
		}
		this.configuredAgentConfigsCache = { workspaceRoot, configs }
		return configs
	}

	private beginProviderFailureTelemetryTurn(): void {
		this.providerFailureTelemetryTurnGate.beginTurn()
	}

	/**
	 * Check if the active API provider uses Cline account auth for the current mode.
	 */
	private isClineManagedProviderActive(): boolean {
		return isClineManagedProvider(this.getActiveProviderId())
	}

	private captureProviderFailure(event: ProviderFailureTelemetry): void {
		const ulid = event.sessionId ?? this.task?.taskId ?? this.sessions.getActiveSession()?.sessionId
		if (!ulid) {
			return
		}
		if (
			event.failurePhase === PROVIDER_FAILURE_PHASE.STREAMING &&
			!this.providerFailureTelemetryTurnGate.shouldCaptureStreamingFailure()
		) {
			return
		}

		const provider = event.providerId ?? this.getSessionProviderId(event.sessionId) ?? "unknown"
		const model = event.modelId ?? this.getSessionModelId(event.sessionId) ?? this.getTaskModelId() ?? "unknown"
		const clineError = ClineError.transform(event.error, model, provider)

		telemetryService.captureProviderApiError({
			ulid,
			model,
			provider,
			errorMessage: clineError.message || String(event.error),
			errorStatus: clineError.status,
			requestId: clineError.requestId,
			errorType: event.errorType,
			failurePhase: event.failurePhase,
			// Every event here is a failure the user actually saw: transient
			// errors are retried inside the provider layer before any event
			// reaches this adapter, and recoverable in-run notices are filtered
			// out upstream. The legacy extension applies the same
			// surfaced-failures-only rule at its emission sites, so the A/B
			// cohorts compare directly with no query-side filtering.
		})
	}

	private emitClineAuthErrorWithTelemetry(task?: string, sessionId?: string): void {
		this.emitClineAuthError(task)
		this.captureProviderFailure({
			sessionId: sessionId ?? this.task?.taskId,
			error: CLINE_ACCOUNT_AUTH_ERROR_MESSAGE,
			providerId: this.getActiveProviderId(),
			errorType: PROVIDER_FAILURE_ERROR_TYPE.AUTH,
			failurePhase: PROVIDER_FAILURE_PHASE.PREFLIGHT,
		})
	}

	/**
	 * Emit a proper auth error for the 'cline' provider when the user is not
	 * logged in. The message sequence drives ErrorRow to render the
	 * "Sign in to Cline" button.
	 *
	 * Message sequence:
	 *   1. say:'task'           – the user's message text
	 *   2. say:'api_req_started' – opens the API request row
	 *   3. ask:'api_req_failed'  – ClineError JSON → ErrorRow renders auth UI
	 */
	private emitClineAuthError(task?: string): void {
		const ts = Date.now()
		const hasConversation = this.task !== undefined
		if (!this.task) {
			this.task = createTaskProxy(
				`auth-error-${ts}`,
				(text?: string, images?: string[], files?: string[]) => this.askResponse(text, images, files),
				() => this.cancelTask(),
			)
		}
		this.pendingStartRetry = task === undefined ? undefined : { task: this.task, prompt: task, hasConversation }

		const clineError = new ClineError(
			{ message: CLINE_ACCOUNT_AUTH_ERROR_MESSAGE, status: 401 },
			undefined, // modelId
			"cline",
		)
		const serializedError = clineError.serialize()

		const failedAskTs = ts + 2
		const messages: ClineMessage[] = [
			{
				ts,
				type: "say",
				say: "task",
				text: task ?? "",
				partial: false,
			},
			{
				ts: ts + 1,
				type: "say",
				say: "api_req_started",
				text: JSON.stringify({
					streamingFailedMessage: serializedError,
				} satisfies ClineApiReqInfo),
				partial: false,
			},
			{
				ts: failedAskTs,
				type: "ask",
				ask: "api_req_failed",
				text: serializedError,
				partial: false,
			},
		]

		this.turnStateTracker.set("error", failedAskTs)

		this.messages.appendAndEmit(messages, {
			type: "status",
			payload: {
				sessionId: this.sessions.getActiveSession()?.sessionId ?? "",
				status: "error",
			},
		})

		this.postStateToWebview().catch(() => {})
	}

	/**
	 * Check if an error message indicates an insufficient credits / balance error
	 * by reshaping it into ClineError format and inspecting the result.
	 */
	private isClineBalanceError(errorMessage: string): boolean {
		try {
			const shaped = JSON.parse(reshapeErrorForWebview({ message: errorMessage }))
			return shaped.code === "insufficient_credits"
		} catch {
			return false
		}
	}

	/**
	 * Emit a balance error for the 'cline' provider when the user has insufficient
	 * credits. Produces the same message sequence as emitClineAuthError so the
	 * webview renders the "Buy Credits" button via CreditLimitError.
	 *
	 * Message sequence:
	 *   1. say:'api_req_started' – streamingFailedMessage holds the ClineError JSON
	 *   2. ask:'api_req_failed'  – ClineError JSON → ErrorRow renders balance UI
	 */
	private emitClineBalanceError(rawErrorMessage: string): void {
		const ts = Date.now()

		// reshapeErrorForWebview extracts structured fields from the SDK error
		// message (which may be plain text or embedded JSON) and produces the
		// ClineError-serialized JSON that the webview's ErrorRow expects.
		const serializedError = reshapeErrorForWebview({
			message: rawErrorMessage,
		})

		const failedAskTs = ts + 1
		const messages: ClineMessage[] = [
			{
				ts,
				type: "say",
				say: "api_req_started",
				text: JSON.stringify({
					streamingFailedMessage: serializedError,
				} satisfies ClineApiReqInfo),
				partial: false,
			},
			{
				ts: failedAskTs,
				type: "ask",
				ask: "api_req_failed",
				text: serializedError,
				partial: false,
			},
		]

		this.turnStateTracker.set("error", failedAskTs)

		this.messages.appendAndEmit(messages, {
			type: "status",
			payload: {
				sessionId: this.sessions.getActiveSession()?.sessionId ?? "",
				status: "error",
			},
		})

		this.postStateToWebview().catch(() => {})
	}

	/**
	 * The first open folder that is not on the allow list. Hooks load from every
	 * folder in the window, so each one is asked about in turn.
	 */
	private async getUntrustedWorkspacePath(): Promise<string | undefined> {
		const folders = await getWindowWorkspaceRoots()
		return (folders.length > 0 ? folders : [await this.getWorkspaceRoot()]).find((folder) => !isWorkspaceTrusted(folder))
	}

	/**
	 * Adds the folder the trust view asked about to the allow list shared with
	 * the CLI and desktop app. A click that arrives after the view has moved on
	 * to another folder is ignored, so nothing is trusted unseen.
	 */
	async trustCurrentWorkspace(folder: string): Promise<void> {
		if (folder === (await this.getUntrustedWorkspacePath())) {
			trustWorkspace(folder)
			HookDiscoveryCache.getInstance().invalidateAll()
		}
		await this.postStateToWebview()
	}

	// ---- Task lifecycle ----

	async initTask(
		prompt?: string,
		images?: string[],
		files?: string[],
		historyItem?: HistoryItem,
		taskSettings?: Partial<Settings>,
		options: { newTab?: boolean; remote?: boolean } = {},
	): Promise<string | undefined> {
		// A request that came from a paired remote device shares the task it
		// starts with remote devices (see runRemoteOriginatedTask).
		const remote = options.remote ?? this.remoteOriginatedTasks > 0
		// The webview asks for trust in place of the chat; this covers the entry
		// points that skip it, such as editor commands.
		if (await this.getUntrustedWorkspacePath()) {
			return undefined
		}
		await this.waitForInitialRemoteConfig()
		if (options.newTab) {
			// A new tab: the focused tab keeps running with its own turn state; the
			// new runtime is installed (and marked streaming) by the task start.
			this.pendingStartRetry = undefined
		} else {
			// A new task is starting — the agent is about to stream.
			this.turnStateTracker.set("streaming")
			// Clear the previous turn's completion signal so this turn's phase is computed fresh.
			this.messageTranslatorState.clearTurnOutcome()
		}
		const taskId = await this.taskStart.initTask(prompt, images, files, historyItem, taskSettings, options)
		return remote ? this.shareIfRemoteOriginated(taskId, remote) : taskId
	}

	/**
	 * Marks a task started by a paired remote device as shared with remote
	 * devices, so the device that started it can drive it. The switch is left
	 * alone for every other start: sharing stays an explicit, host-side choice.
	 */
	private async shareIfRemoteOriginated(taskId: string | undefined, remote: boolean): Promise<string | undefined> {
		if (!remote || !taskId) {
			return taskId
		}
		const runtime = this.runtimeFor(taskId)
		if (runtime && !runtime.remoteControlEnabled) {
			runtime.remoteControlEnabled = true
			this.rememberRemoteShared(runtime.sessionId, true)
			await this.postStateToWebview()
		}
		return taskId
	}

	/** Plan/act mode governing the displayed task. */
	private getDisplayedTaskMode(): Mode {
		return this.stateManager.getGlobalSettingsKey("mode") === "plan" ? "plan" : "act"
	}

	async reinitExistingTaskFromId(taskId: string): Promise<void> {
		await this.waitForInitialRemoteConfig()
		this.turnStateTracker.set("streaming")
		this.messageTranslatorState.clearTurnOutcome()
		await this.taskStart.reinitExistingTaskFromId(taskId)
	}

	async cancelTask(): Promise<void> {
		const focusedSession = this.sessions.getActiveSession()
		// A Cancel only acts on a conversation that is actually running. One that reaches an
		// idle conversation — a client still showing a phase from before the turn ended, or
		// the second click after the abort landed — must not stamp "resumable" on it, fence
		// the epoch for the other tabs, or append a resume_task ask that offers to resume a
		// turn that never existed.
		const hasWorkToCancel =
			focusedSession !== undefined &&
			(focusedSession.isRunning ||
				focusedSession.queuedPromptCount > 0 ||
				this.interactionsFor(focusedSession.sessionId).hasPendingInteraction())
		if (!hasWorkToCancel) {
			Logger.log("[SdkController] cancelTask: the focused conversation is not running; ignoring")
			return
		}
		// Fence first: mark resumable and invalidate provisioning before any abort await,
		// so straggler work cannot restore the cancelled turn's streaming state.
		this.turnStateTracker.set("resumable")
		this.messageTranslatorState.subagentRegistry.cancelRunning()
		this.messageTranslatorState.agentBus.cancelRunning()
		await this.taskControl.cancelTask()
	}

	async cancelBackgroundCommand(): Promise<void> {
		stubWarn("cancelBackgroundCommand")
	}

	/**
	 * "Proceed While Running": detach every in-flight foreground terminal
	 * command. Each pending run_commands call returns its partial output plus
	 * the log file path the remaining output is redirected to, and the agent
	 * turn continues while the commands keep running in their terminals.
	 */
	async proceedWhileRunningCommand(): Promise<void> {
		const detached = this.foregroundCommands.proceedWhileRunning()
		if (detached === 0) {
			Logger.warn("[SdkController] proceedWhileRunningCommand: No foreground command is running")
		}
	}

	async cancelQueuedPrompt(promptId: string): Promise<void> {
		const trimmedPromptId = promptId.trim()
		if (!trimmedPromptId) {
			Logger.warn("[SdkController] cancelQueuedPrompt: Missing prompt id")
			return
		}

		const activeSession = this.sessions.getActiveSession()
		if (!activeSession) {
			Logger.warn("[SdkController] cancelQueuedPrompt: No active session")
			return
		}

		const result = await activeSession.sdkHost.pendingPrompts("delete", {
			sessionId: activeSession.sessionId,
			promptId: trimmedPromptId,
		})
		if (!result.removed) {
			Logger.warn(`[SdkController] cancelQueuedPrompt: Prompt not found: ${trimmedPromptId}`)
		}
		await this.postStateToWebview()
	}

	/**
	 * Manually compact (condense) the active task's conversation. Triggered by
	 * the compact button and the `/compact` (alias `/smol`) slash command.
	 * Mirrors the CLI's `/compact` local command: runs an SDK manual compaction
	 * and persists the compaction sidecar so the model's working context is
	 * reduced on the next turn and later resumes.
	 */
	async compactTask(): Promise<void> {
		await this.compaction.compactTask()
	}

	async clearTask(): Promise<void> {
		this.pendingStartRetry = undefined
		// No active task — UI returns to idle (input enabled, no buttons/thinking).
		this.turnStateTracker.set("idle")
		await this.taskControl.clearTask()
		await this.postStateToWebview()
	}

	async handleTaskCreation(prompt: string): Promise<void> {
		await this.initTask(prompt)
	}

	/**
	 * Send a follow-up message to the active session.
	 * This is the "askResponse" equivalent — continues the conversation.
	 *
	 * Like initTask(), this is fire-and-forget: core.send() blocks until
	 * the agent turn completes, but events stream in real-time via the
	 * subscription. We do NOT await the send — the gRPC handler needs to
	 * return immediately so the webview stays responsive.
	 */
	async askResponse(prompt?: string, images?: string[], files?: string[]): Promise<void> {
		// A start retry answers only the next response to the task that showed
		// the error; a task opened since then does not inherit it.
		const retry = this.pendingStartRetry
		this.pendingStartRetry = undefined
		if (retry && retry.task === this.task) {
			const askResponse = this.task.taskState.askResponse
			if (askResponse === "yesButtonClicked") {
				// A Retry click carries no attachments of its own (protobuf decodes the
				// omitted field as an empty list), so the failed start's attachments stand.
				await this.initTask(retry.prompt, images?.length ? images : retry.images, files)
				return
			}
			// A task that failed before it had a session has nothing to
			// continue, so a prompt typed in the composer starts it again. With
			// attachments but no text, the original prompt is kept.
			if (askResponse === "messageResponse" && !retry.hasConversation) {
				await this.initTask(prompt?.trim() ? prompt : retry.prompt, images, files)
				return
			}
		}

		const turnStateBefore = this.turnStateTracker.get()

		// Answering an ask / continuing after completion / resuming a cancelled task all kick off a
		// new agent turn — move the authoritative phase to "streaming" so the footer shows
		// Thinking + Cancel (and not the stale resumable/completed/awaiting_followup buttons or the
		// scroll-arrow default). Mirrors initTask(). The webview gates turnState by seq, and the
		// session-event coordinator will set the terminal phase (completed/awaiting_followup/error)
		// when this turn ends.
		this.turnStateTracker.set("streaming")
		// Clear the previous turn's completion signal so this new turn's phase is computed fresh.
		this.messageTranslatorState.clearTurnOutcome()
		// The webview only learns the phase through a full state post. Without one here it would
		// keep the stale terminal phase (and hide the thinking indicator) until the first session
		// event of the new turn posts state — a visible delay after every follow-up/approval.
		this.postStateToWebview().catch((error) => {
			Logger.error("[SdkController] Failed to post state after askResponse phase change:", error)
		})
		await this.followups.askResponse(prompt, images, files, this.task?.taskState?.askResponse, turnStateBefore.phase)
	}

	async editMessageAndRegenerate(input: {
		messageTs: number
		text: string
		images?: string[]
		files?: string[]
		restoreWorkspace?: boolean
	}): Promise<void> {
		// Reads the mode setting and replaces the session outside the rebuild
		// lock; tracking it makes a concurrent mode toggle wait for the result.
		await this.sessions.trackSessionStart(() => this.performEditMessageAndRegenerate(input))
	}

	private async performEditMessageAndRegenerate(input: {
		messageTs: number
		text: string
		images?: string[]
		files?: string[]
		restoreWorkspace?: boolean
	}): Promise<void> {
		const editedText = input.text.trim()
		if (!editedText && (input.images?.length ?? 0) === 0 && (input.files?.length ?? 0) === 0) {
			throw new Error("Edited message cannot be empty")
		}

		const activeSession = this.sessions.getActiveSession()
		const currentTask = this.task
		if (!currentTask) {
			throw new Error("No active task to edit")
		}

		const clineMessages = currentTask.messageStateHandler.getClineMessages()
		const targetIndex = clineMessages.findIndex((message) => message.ts === input.messageTs)
		if (targetIndex === -1) {
			throw new Error("Message to edit was not found")
		}
		const targetMessage = clineMessages[targetIndex]
		if (targetMessage.type !== "say" || (targetMessage.say !== "task" && targetMessage.say !== "user_feedback")) {
			throw new Error("Only user messages can be edited")
		}

		const userOrdinal = clineMessages.slice(0, targetIndex + 1).filter(isVisibleCheckpointUserMessage).length
		const canRestoreWorkspace = getCheckpointRunCountForMessage(clineMessages, targetIndex) !== undefined
		const sourceSessionId = activeSession?.sessionId ?? currentTask.taskId
		let sdkMessages: SdkUserMessage[]
		let tempHost: VscodeSessionHost | undefined
		const sessionHost = activeSession?.sdkHost ?? (tempHost = await this.createRemoteConfigAwareSessionHost())
		try {
			sdkMessages = (await readCurrentMessages(sessionHost, sourceSessionId)) as SdkUserMessage[]
			const sdkTargetIndex = findSdkUserMessageIndexByOrdinal(sdkMessages, userOrdinal)
			if (sdkTargetIndex === -1) {
				throw new Error("Could not map edited message to the conversation history")
			}
			const checkpointRunCount = getSdkCheckpointRunCountForMessageIndex(sdkMessages, sdkTargetIndex)

			const initialMessages = sdkMessages.slice(0, sdkTargetIndex) as Parameters<
				VscodeSessionHost["start"]
			>[0]["initialMessages"]
			const firstUserMessage = sdkMessages.find(
				(message) => message.role === "user" && !!extractSdkUserText(message) && !isSyntheticSdkUserMessage(message),
			)
			const historyTitle =
				userOrdinal === 1
					? editedText
					: extractSdkUserText(firstUserMessage ?? {}) || clineMessages[0]?.text || editedText
			const fallbackCwd = await this.getWorkspaceRoot()
			const [sessionRecord, historyItem] = await Promise.all([
				sessionHost.get(sourceSessionId).catch(() => undefined),
				this.taskHistory.findHistoryItem(currentTask.taskId).catch(() => undefined),
			])
			const workspaceCheckpoint =
				checkpointRunCount === undefined
					? undefined
					: findCheckpointForRun(readSessionCheckpointHistory(sessionRecord), checkpointRunCount)
			if (input.restoreWorkspace && !workspaceCheckpoint) {
				throw new Error("No workspace checkpoint is available for this message")
			}
			const cwd =
				sessionRecord?.cwd?.trim() ||
				sessionRecord?.workspaceRoot?.trim() ||
				historyItem?.cwdOnTaskInitialization?.trim() ||
				fallbackCwd
			const mode = this.stateManager.getTaskSetting(currentTask.taskId, "mode") === "plan" ? "plan" : "act"
			const config = await this.sessionConfigBuilder.build({
				cwd,
				mode,
				prompt: historyTitle,
				taskId: currentTask.taskId,
			})
			assertClineProviderAvailable(config.providerId)
			if (usesClineAccountAuth(config.providerId) && !config.apiKey) {
				this.emitClineAuthErrorWithTelemetry(editedText)
				return
			}

			const resolvedPrompt = await this.resolveContextMentions(editedText)
			const startInput = {
				...buildStartSessionInput(config, { prompt: historyTitle, cwd, mode }),
				initialMessages,
				sessionMetadata: {
					title: historyTitle,
					modelId: config.modelId,
					...(checkpointRunCount
						? { checkpoint: createRestoredCheckpointMetadata(sessionRecord, checkpointRunCount) }
						: {}),
				},
			}

			if (input.restoreWorkspace) {
				if (activeSession?.isRunning) {
					throw new Error("Wait for the current run to finish before restoring workspace changes")
				}
				if (!canRestoreWorkspace || checkpointRunCount === undefined) {
					throw new Error("Workspace restore is only available for messages that started an agent run")
				}
				await sessionHost.restore({
					sessionId: sourceSessionId,
					checkpointRunCount,
					cwd,
					restore: {
						messages: false,
						workspace: true,
						omitCheckpointMessageFromSession: true,
					},
				})
			}

			// The edit supersedes the old session — settle any pending tool
			// approval / ask_question exactly like cancelTask does. Without this,
			// the old run stays suspended forever on a promise nothing can
			// resolve, and the stale parked resolver intercepts later responses.
			this.interactions.clearPending("Superseded by an edited message")

			const { startResult, sdkHost } = await this.sessions.startNewSession(startInput)

			this.turnStateTracker.set("streaming")
			this.messageTranslatorState.clearTurnOutcome()
			this.resetMessageTranslatorAndFence()

			const task = createTaskProxy(
				startResult.sessionId,
				(text?: string, images?: string[], files?: string[]) => this.askResponse(text, images, files),
				() => this.cancelTask(),
			)
			this.task = task

			const newHistoryItem = createHistoryItemFromSession(startResult.sessionId, historyTitle, config.modelId, cwd)
			await this.taskHistory.updateTaskHistoryItem(newHistoryItem)

			const visibleMessages = clineMessages.slice(0, targetIndex)
			if (visibleMessages.length > 0) {
				task.messageStateHandler.addMessages(visibleMessages)
			}
			task.messageStateHandler.addMessages([
				{
					ts: nextTranscriptTs(this.messages),
					type: "say",
					say: userOrdinal === 1 ? "task" : "user_feedback",
					text: editedText,
					images: input.images,
					files: input.files,
					partial: false,
				},
			])
			await this.postStateToWebview()

			this.sessions.fireAndForgetSend(sdkHost, startResult.sessionId, resolvedPrompt, input.images, input.files)
		} finally {
			await tempHost?.dispose("editMessageAndRegenerate")
		}
	}

	async restoreCheckpoint(input: { checkpointRunCount: number; restoreType: ClineCheckpointRestore }): Promise<void> {
		// Reads the mode setting and swaps the session outside the rebuild lock;
		// tracking it makes a concurrent mode toggle wait for the result.
		await this.sessions.trackSessionStart(() => this.performRestoreCheckpoint(input))
	}

	private async performRestoreCheckpoint(input: {
		checkpointRunCount: number
		restoreType: ClineCheckpointRestore
	}): Promise<void> {
		const restoreMessages = input.restoreType === "task" || input.restoreType === "taskAndWorkspace"
		const restoreWorkspace = input.restoreType === "workspace" || input.restoreType === "taskAndWorkspace"
		const checkpointRunCount = Number(input.checkpointRunCount)
		if (!Number.isInteger(checkpointRunCount) || checkpointRunCount < 1) {
			throw new Error("checkpointRunCount must be a positive integer")
		}

		const activeSession = this.sessions.getActiveSession()
		const currentTask = this.task
		if (!activeSession || !currentTask) {
			throw new Error("No active task to restore")
		}
		// Check before cancelling, so a blocked restore leaves the running task alone.
		if (restoreMessages) {
			assertClineProviderAvailable(this.getActiveProviderId())
		}
		if (activeSession.isRunning) {
			await this.cancelTask()
		}

		const currentMessages = currentTask.messageStateHandler.getClineMessages()
		const target = restoreMessages ? findVisibleCheckpointUserMessageByRun(currentMessages, checkpointRunCount) : undefined
		if (restoreMessages && !target) {
			throw new Error(`Could not find user message for checkpoint run ${checkpointRunCount}`)
		}

		const cwd = await this.getWorkspaceRoot()
		const mode = this.stateManager.getTaskSetting(currentTask.taskId, "mode") === "plan" ? "plan" : "act"
		const firstUserMessage = currentMessages.find(isVisibleCheckpointUserMessage)
		const restoredText = target?.message.text ?? ""
		const historyTitle = checkpointRunCount === 1 ? restoredText : firstUserMessage?.text || restoredText
		const config = restoreMessages
			? await this.sessionConfigBuilder.build({ cwd, mode, prompt: historyTitle, taskId: currentTask.taskId })
			: undefined
		if (config && usesClineAccountAuth(config.providerId) && !config.apiKey) {
			this.emitClineAuthErrorWithTelemetry(restoredText)
			return
		}

		const startInput = config
			? {
					...buildStartSessionInput(config, { prompt: historyTitle, cwd, mode }),
					sessionMetadata: {
						title: historyTitle,
						modelId: config.modelId,
					},
				}
			: undefined

		const restored = await this.sessions.restoreActiveSession({
			sessionId: activeSession.sessionId,
			checkpointRunCount,
			cwd,
			restore: {
				messages: restoreMessages,
				workspace: restoreWorkspace,
				omitCheckpointMessageFromSession: true,
			},
			...(startInput ? { start: startInput } : {}),
		})

		if (!restoreMessages) {
			await this.postStateToWebview()
			return
		}

		if (!restored.sessionId || !restored.startResult || !target) {
			throw new Error("Checkpoint restore did not return a new session")
		}

		this.turnStateTracker.set("idle")
		this.messageTranslatorState.clearTurnOutcome()
		this.resetMessageTranslatorAndFence()

		const task = createTaskProxy(
			restored.sessionId,
			(text?: string, images?: string[], files?: string[]) => this.askResponse(text, images, files),
			() => this.cancelTask(),
		)
		this.task = task

		const newHistoryItem = createHistoryItemFromSession(restored.sessionId, historyTitle, config?.modelId ?? "", cwd)
		await this.taskHistory.updateTaskHistoryItem(newHistoryItem)

		const visibleMessages = currentMessages.slice(0, target.index)
		if (visibleMessages.length > 0) {
			this.messages.replaceMessages(visibleMessages)
		}

		this.checkpointRestoreInput = {
			text: restoredText,
			images: target.message.images ?? [],
			files: target.message.files ?? [],
			sessionId: restored.sessionId,
		}
		await this.postStateToWebview()
	}

	/**
	 * Diffs the latest checkpoint — snapshotted when the user's last message
	 * started a run — against the current working tree. Returns undefined when
	 * no checkpoint exists (e.g. the workspace is not a git repository).
	 * Throws when there is no task at all.
	 */
	private async computeLatestCheckpointChanges(): Promise<CompareCheckpointResult["diffs"] | undefined> {
		const activeSession = this.sessions.getActiveSession()
		const sessionId = activeSession?.sessionId ?? this.task?.taskId
		if (!sessionId) {
			throw new Error("No active task to show changes for")
		}
		// After a window reload the latest task is shown from history without a
		// live session, so fall back to a temporary host for the comparison.
		let tempHost: VscodeSessionHost | undefined
		const sessionHost = activeSession?.sdkHost ?? (tempHost = await this.createRemoteConfigAwareSessionHost())
		try {
			if (!sessionHost.compareCheckpoint) {
				throw new Error("This session host does not support checkpoint comparison")
			}

			const sessionRecord = await sessionHost.get(sessionId)
			const latestCheckpoint = readSessionCheckpointHistory(sessionRecord).reduce(
				(latest, entry) => (!latest || entry.runCount > latest.runCount ? entry : latest),
				undefined as ReturnType<typeof readSessionCheckpointHistory>[number] | undefined,
			)
			if (!latestCheckpoint) {
				return undefined
			}

			const cwd = sessionRecord?.cwd?.trim() || sessionRecord?.workspaceRoot?.trim() || (await this.getWorkspaceRoot())
			const { diffs } = await sessionHost.compareCheckpoint({
				sessionId,
				checkpointRunCount: latestCheckpoint.runCount,
				cwd,
			})
			return diffs
		} finally {
			await tempHost?.dispose("viewLatestCheckpointChanges")
		}
	}

	/**
	 * Whether Reset Code can restore the workspace from the user message with
	 * the given ts. Answered when the user opens the message for editing, so
	 * the checkpoint written for the latest turn is visible. The message is
	 * mapped to its run the same way editMessageAndRegenerate maps it, so a
	 * positive answer means that edit will find the checkpoint too.
	 *
	 * After a window reload the latest task is shown from history without a
	 * live session; then, as in editMessageAndRegenerate, a temporary host is
	 * created for the read and disposed afterwards.
	 */
	async hasWorkspaceCheckpointForMessage(messageTs: number): Promise<boolean> {
		const activeSession = this.sessions.getActiveSession()
		const currentTask = this.task
		if (!currentTask) {
			return false
		}
		const clineMessages = currentTask.messageStateHandler.getClineMessages()
		const targetIndex = clineMessages.findIndex((message) => message.ts === messageTs)
		if (targetIndex === -1 || getCheckpointRunCountForMessage(clineMessages, targetIndex) === undefined) {
			return false
		}
		const userOrdinal = clineMessages.slice(0, targetIndex + 1).filter(isVisibleCheckpointUserMessage).length
		const sessionId = activeSession?.sessionId ?? currentTask.taskId
		let tempHost: VscodeSessionHost | undefined
		try {
			const sessionHost = activeSession?.sdkHost ?? (tempHost = await this.createRemoteConfigAwareSessionHost())
			const [sessionRecord, sdkMessages] = await Promise.all([
				sessionHost.get(sessionId),
				readCurrentMessages(sessionHost, sessionId) as Promise<SdkUserMessage[]>,
			])
			const sdkIndex = findSdkUserMessageIndexByOrdinal(sdkMessages, userOrdinal)
			if (sdkIndex === -1) {
				return false
			}
			const runCount = getSdkCheckpointRunCountForMessageIndex(sdkMessages, sdkIndex)
			return (
				runCount !== undefined &&
				findCheckpointForRun(readSessionCheckpointHistory(sessionRecord), runCount) !== undefined
			)
		} catch (error) {
			Logger.debug(`[SdkController] Failed to resolve workspace checkpoint for message ${messageTs}: ${error}`)
			return false
		} finally {
			try {
				await tempHost?.dispose("workspaceCheckpointForMessage")
			} catch (error) {
				Logger.debug(`[SdkController] Failed to dispose workspace checkpoint host: ${error}`)
			}
		}
	}

	/**
	 * Gates the "View Changes" button on the completion row: the number of
	 * files changed since the latest checkpoint, or 0 when nothing can be
	 * compared (no task, no checkpoint, comparison failure).
	 */
	async getLatestCheckpointChangesCount(): Promise<number> {
		try {
			return (await this.computeLatestCheckpointChanges())?.length ?? 0
		} catch (error) {
			Logger.debug(`[SdkController] Failed to count latest checkpoint changes: ${error}`)
			return 0
		}
	}

	/**
	 * "View Changes" on the completion row: opens a multi-file diff of
	 * everything that changed between the latest checkpoint — snapshotted when
	 * the user's last message started this run — and the current working tree.
	 */
	async viewLatestCheckpointChanges(): Promise<void> {
		const diffs = await this.computeLatestCheckpointChanges()
		if (diffs === undefined) {
			HostProvider.window.showMessage({
				type: ShowMessageType.INFORMATION,
				message: "No checkpoint was taken for this task. Checkpoints require the workspace to be a git repository.",
			})
			return
		}
		if (diffs.length === 0) {
			HostProvider.window.showMessage({
				type: ShowMessageType.INFORMATION,
				message: "No file changes found since your last message.",
			})
			return
		}

		await HostProvider.diff.openMultiFileDiff({
			title: "Changes since your last message",
			diffs: diffs.map((diff) => ({
				filePath: diff.filePath,
				leftContent: diff.leftContent,
				rightContent: diff.rightContent,
			})),
		})
	}

	/**
	 * Show a task from history by loading its messages.
	 * This does NOT start inference — it just loads the task for viewing.
	 *
	 * IMPORTANT: We do NOT call clearTask() here because clearTask() sets
	 * this.task = undefined and may trigger async operations (session stop/dispose)
	 * that race with the new task proxy creation. If any of those async operations
	 * trigger postStateToWebview() while this.task is undefined, the webview
	 * receives a state with no currentTaskItem/clineMessages and flashes back
	 * to the welcome screen (S6-6/S6-23 fix).
	 *
	 * Instead, we:
	 * 1. Silently tear down the active session (unsubscribe + stop in background)
	 * 2. Create the new task proxy with loaded messages BEFORE any state push
	 * 3. Only then push state to the webview
	 *
	 * Delegates straight to the coordinator (including the history lookup) so
	 * the "latest selection wins" generation is allocated synchronously at the
	 * moment of the request — awaiting the lookup here first would let a
	 * stalled older request grab a NEWER generation than a later selection and
	 * replace it.
	 *
	 * A conversation that is already live — the focused tab or a background one —
	 * is brought to the view by focus, never reopened from history: reopening
	 * ends its session, which aborts a turn that is still running. Selecting the
	 * running conversation in the remote UI's Recents list (or in the sidebar's
	 * history view) is exactly that re-selection, and it must not interrupt the
	 * work in progress.
	 */
	async showTaskWithId(taskId: string): Promise<TaskResponse> {
		if (this.hasLiveSession(taskId)) {
			await this.focusTask(taskId)
			return historyItemToTaskResponse(await this.liveHistoryItem(taskId))
		}
		const historyItem = await this.taskControl.showTaskWithId(taskId)
		if (!historyItem) {
			throw new Error(`Task not found in history: ${taskId}`)
		}
		return historyItemToTaskResponse(historyItem)
	}

	/**
	 * The HistoryItem for a conversation that is open right now. History can miss
	 * a live conversation (a history cache that has not caught up), and a focus
	 * switch must not fail on that: fall back to the live task's own title.
	 */
	private async liveHistoryItem(taskId: string): Promise<HistoryItem> {
		const found = await this.taskHistory.findHistoryItem(taskId).catch(() => undefined)
		if (found) {
			return found
		}
		const task = this.runtimeFor(taskId)?.task
		return {
			id: taskId,
			ts: Date.now(),
			task: task ? this.taskTitleFor(task) : "",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		}
	}

	/**
	 * Whether `taskId` is a conversation that is already open in this process —
	 * the focused tab or a background one. Such a conversation is
	 * shown by focus; reopening it from history or reconnecting its sandbox would
	 * end its session and abort a turn that is still running.
	 */
	private hasLiveSession(taskId: string): boolean {
		return Boolean(this.sessions.getSession(taskId) && this.runtimeFor(taskId))
	}

	// ---- Open tabs ----

	/**
	 * The open tabs of the task view: every live session, in the order it was
	 * opened, focused one included. A session whose approval or ask_question is
	 * waiting needs input; a running one is streaming; the rest are idle but
	 * still open and still resumable.
	 *
	 * The conversation the task view shows counts as an open conversation even
	 * when it has no live session yet — opened from history, or restored after a
	 * window reload (see restoreOpenTabs). Without it the task view would show a
	 * conversation that has no tab, no remote-control switch to flip (the chip
	 * needs the focused tab), and no way to share it with paired devices until
	 * the user sent a prompt to start a session.
	 */
	listOpenTasks(): OpenTaskTab[] {
		// `listSessions` is absent on single-session test doubles; report no tabs there.
		const tabs: OpenTaskTab[] = (this.sessions.listSessions?.() ?? []).map((session) => {
			const runtime = this.runtimeFor(session.sessionId)
			const task = runtime?.task ?? (this.focusedTask?.taskId === session.sessionId ? this.focusedTask : undefined)
			const status: OpenTaskTab["status"] = runtime?.interactions.hasPendingInteraction()
				? "needs-input"
				: session.isRunning
					? "running"
					: "idle"
			return {
				id: session.sessionId,
				title: task ? this.taskTitleFor(task) : session.sessionId,
				status,
				focused: this.taskForView()?.taskId === session.sessionId,
				remote: runtime?.remoteControlEnabled === true,
			}
		})
		const shown = this.taskForView()
		if (shown && !tabs.some((tab) => tab.id === shown.taskId)) {
			tabs.push({
				id: shown.taskId,
				title: this.taskTitleFor(shown),
				status: "idle",
				focused: true,
				remote: this.runtimeFor(shown.taskId)?.remoteControlEnabled === true,
			})
		}
		return tabs
	}

	/**
	 * Live state of one open conversation — focused or background — for
	 * per-session observers such as the remote notifier: its title, turn phase
	 * and transcript. Returns undefined when the conversation has no live
	 * session.
	 */
	conversationState(taskId: string): { title?: string; phase: string; messages: ClineMessage[] } | undefined {
		const runtime = this.runtimeFor(taskId)
		if (!runtime) {
			return undefined
		}
		const task = runtime.task
		return {
			title: task ? this.taskTitleFor(task) : undefined,
			phase: runtime.turnState.currentPhase,
			messages: task?.messageStateHandler?.getClineMessages?.() ?? [],
		}
	}

	/**
	 * Brings an open tab to the task view. A live session only changes focus —
	 * the tab that loses focus keeps running in the background. A tab whose
	 * session already ended is reopened from history instead.
	 */
	async focusTask(taskId: string): Promise<void> {
		const viewId = this.currentViewId()
		if (viewId) {
			await this.focusTaskInView(viewId, taskId)
			return
		}
		const runtime = this.runtimeFor(taskId)
		if (!runtime || !this.sessions.getSession(taskId)) {
			await this.showTaskWithId(taskId)
			return
		}
		if (this.focusedTask?.taskId === taskId) {
			return
		}
		this.sessions.focusSession(taskId)
		// Installing the other tab's task bumps the replica fence (see the `task`
		// setter), so the snapshot that follows replaces the transcript clients
		// show instead of merging the two tabs' rows, and drops partials still in
		// flight for the tab we just left.
		this.task = runtime.task
		// Swap the settings overlay to this tab's own before posting state, so the
		// model/mode the webview shows is this conversation's, not the last tab's.
		await this.stateManager.focusTask(taskId)
		await this.postStateToWebview()
	}

	/**
	 * Brings an open tab to one editor-tab panel's view. The host's focus — what
	 * the sidebar and paired remote devices show — is left alone.
	 */
	private async focusTaskInView(viewId: string, taskId: string): Promise<void> {
		const runtime = this.runtimeFor(taskId)
		if (!runtime || !this.sessions.getSession(taskId)) {
			// Not live: open it from history into this view. showTaskWithId installs
			// through the `task` setter, which routes to the calling view.
			await this.showTaskWithId(taskId)
			return
		}
		if (this.viewTaskIds.get(viewId) === taskId) {
			return
		}
		this.task = runtime.task
		// Read this conversation's settings overlay if it has not been loaded yet.
		// Which overlay the view reads is resolved from the view itself, so the
		// host's focused overlay is untouched.
		try {
			await this.stateManager.loadTaskSettings(taskId)
		} catch (error) {
			Logger.debug(`[SdkController] focusTaskInView: could not load task settings: ${error}`)
		}
		await this.postStateToWebview()
	}

	/**
	 * Closes one tab: ends that session — and only that session — drops its
	 * runtime, and moves focus to another open tab when the closed tab was the
	 * focused one. Background tabs keep running through this.
	 */
	async closeTask(taskId: string): Promise<void> {
		const wasFocused = this.focusedTask?.taskId === taskId
		const runtime = this.runtimeFor(taskId)
		if (wasFocused) {
			// The view leaves the tab first; its runtime is dropped below, once the
			// session is gone (the setter keeps a still-live session's runtime).
			this.task = undefined
		}
		// An editor tab showing this conversation goes back to its welcome screen:
		// the conversation is closed, not just hidden.
		for (const [viewId, boundTaskId] of [...(this.viewTaskIds ?? [])]) {
			if (boundTaskId === taskId) {
				this.viewTaskIds.delete(viewId)
			}
		}
		await this.sessions.endSession(taskId, "closeTask")
		// Nothing streams into a closed tab: drop its runtime now the session ended.
		if (runtime && this.runtimeFor(taskId) === runtime) {
			this.disposeRuntime(runtime.task)
		}
		// A paired device looking at this conversation moves to one it may still
		// see rather than to a blank screen.
		this.rebindRemoteViews()
		if (wasFocused) {
			const next = this.sessions.listSessions()[0]
			if (next) {
				await this.focusTask(next.sessionId)
				await this.releaseRemoteControlIfUnused()
				return
			}
			this.turnStateTracker.set("idle")
		}
		await this.releaseRemoteControlIfUnused()
		await this.postStateToWebview()
	}

	/** A tab's label: the first user prompt of its transcript, else its id. */
	private taskTitleFor(task: TaskProxy): string {
		const messages = task.messageStateHandler.getClineMessages()
		const prompt = messages.find(
			(message) =>
				message.type === "say" && (message.say === "task" || message.say === "user_feedback") && message.text?.trim(),
		)
		const firstLine = prompt?.text?.trim().split("\n")[0].trim()
		return firstLine ? firstLine.slice(0, 120) : task.taskId
	}

	// ---- Open tabs across a window reload ----

	/**
	 * The window's workspace identity, so the remembered tabs belong to the window
	 * that saved them. Returns "" when there is nothing to compare against — an
	 * empty window, or a host that has not answered yet during activation — which
	 * reads as "unknown", never as "a different window" (see restoreOpenTabs).
	 * Cached once it resolves to something, so an empty window re-probes (only
	 * when the tabs change) instead of pinning "" for the window's whole life.
	 */
	private async openTabsWorkspaceKey(): Promise<string> {
		if (this.openTabsWorkspace) {
			return this.openTabsWorkspace
		}
		try {
			const roots = await getWindowWorkspaceRoots()
			const key = roots.join("|")
			if (key) {
				this.openTabsWorkspace = key
			}
			return key
		} catch (error) {
			Logger.debug(`[SdkController] Could not resolve the workspace for the remembered tabs: ${error}`)
			return ""
		}
	}

	/**
	 * The conversations open in the sidebar's task view, in open order: the live
	 * sessions, plus the conversation the view shows when it has no live session
	 * (opened from history, or restored after a window reload). Host-scoped — an
	 * editor-tab panel's own conversation is not one of the window's tabs.
	 */
	private openConversationIds(): string[] {
		const ids = (this.sessions.listSessions?.() ?? []).map((session) => session.sessionId)
		const focused = this.focusedTask?.taskId
		if (focused && !ids.includes(focused)) {
			ids.push(focused)
		}
		return ids
	}

	/**
	 * Remembers the conversations that are open and the one the task view shows,
	 * so a window reload can put the task view back the way the user left it.
	 * Called on every state push: it writes only when the tabs or the focus moved.
	 */
	private async rememberOpenTabs(): Promise<void> {
		// The window's tabs are not the truth until the previous window's have been
		// reopened: at startup there are no sessions yet, and writing that would
		// erase the record restoreOpenTabs is about to read (and would drop the
		// tabs of a restore still in flight).
		if (!this.openTabsRestored || this.restoringOpenTabs) {
			return
		}
		// A restored conversation has no live session yet; counting only sessions
		// here would drop it from the record on the first state push, and the next
		// reload would come back to an empty window.
		const ids = this.openConversationIds()
		const focused = this.focusedTask?.taskId
		const onDraft = !focused
		const saved = this.stateManager.getGlobalStateKey("openTaskViewState")
		if (
			saved &&
			saved.focused === focused &&
			saved.onDraft === onDraft &&
			saved.ids.length === ids.length &&
			saved.ids.every((id, index) => id === ids[index])
		) {
			return
		}
		const workspace = await this.openTabsWorkspaceKey()
		// The tabs may have moved on while the workspace was being resolved.
		const latest = this.openConversationIds()
		const latestFocused = this.focusedTask?.taskId
		this.stateManager.setGlobalState("openTaskViewState", {
			workspace,
			ids: latest,
			focused: latestFocused,
			onDraft: !latestFocused,
		})
	}

	/**
	 * Reopens the conversations that were open when the window last closed and
	 * refocuses the one the task view was showing.
	 *
	 * A window reload starts a fresh extension host with no sessions, which used
	 * to leave the task view on the new-task screen: the conversation, its
	 * transcript and its remote-control switch were all gone until the user found
	 * it in history again. Reopening installs each conversation's runtime, which
	 * restores its remote-control switch as well (see ensureRuntime), so a
	 * conversation shared with remote devices is shared again without the user
	 * touching anything.
	 *
	 * Runs once per window. A conversation that no longer exists in history is
	 * skipped; only the newest few tabs are reopened (plus any that are shared
	 * with remote devices, which a paired phone expects to still reach), so
	 * activation does not read the transcript of every tab a long-lived window had.
	 */
	async restoreOpenTabs(): Promise<void> {
		if (this.openTabsRestored) {
			return
		}
		this.openTabsRestored = true
		// Until the restore is done, a state push must not remember the empty
		// startup tabs over the record it is reading: the webview resolves while
		// the transcripts are still loading.
		this.restoringOpenTabs = true
		try {
			await this.restoreRememberedTabs()
		} finally {
			this.restoringOpenTabs = false
		}
		await this.postStateToWebview()
	}

	/** The body of restoreOpenTabs: reads the record and reopens what it names. */
	private async restoreRememberedTabs(): Promise<void> {
		const saved = this.stateManager.getGlobalStateKey("openTaskViewState")
		if (!saved || !Array.isArray(saved.ids) || saved.ids.length === 0) {
			return
		}
		const workspace = await this.openTabsWorkspaceKey()
		if (saved.workspace && workspace && saved.workspace !== workspace) {
			// Another window's tabs (a second window on another project saved last):
			// this window starts clean rather than opening someone else's work. Only
			// two *known*, different workspaces can say that — an empty window, or a
			// host that has not answered yet, resolves to "" and must not cost the
			// window its tabs.
			return
		}
		const ids = saved.ids
		const focused = saved.focused
		const newest = ids.slice(-MAX_RESTORED_OPEN_TASKS)
		const remembered = ids.filter((id) => newest.includes(id) || this.isTaskSharedWithRemote(id))
		Logger.info(
			`[SdkController] Reopening ${remembered.length} conversation(s) from the previous window${focused ? `, focused ${focused}` : ""}`,
		)
		try {
			await this.waitForInitialRemoteConfig()
		} catch (error) {
			Logger.debug(`[SdkController] Restoring conversations before remote config was ready: ${error}`)
		}
		for (const id of remembered) {
			if (this.hasLiveSession(id)) {
				continue
			}
			try {
				await this.showTaskWithId(id)
				// The switch this conversation had before the reload is on again
				// (ensureRuntime reads remoteSharedTaskIds), so the bridge has to be
				// listening for it: a restored conversation has no session start to
				// trigger this the way a new one does (see onTaskInstalled).
				this.rearmRestoredRemoteControl(this.runtimeFor(id))
			} catch (error) {
				Logger.debug(`[SdkController] Could not restore conversation ${id}: ${error}`)
			}
		}
		if (focused && remembered.includes(focused) && this.focusedTask?.taskId !== focused) {
			try {
				await this.focusTask(focused)
			} catch (error) {
				Logger.debug(`[SdkController] Could not restore focus to ${focused}: ${error}`)
			}
		}
		if (!focused && saved.onDraft) {
			// The window was left on the new-task screen: keep it there with the tabs
			// open behind it, instead of focusing the last restored one.
			await this.clearTask()
		}
	}

	// ---- Per-device remote views ----

	/**
	 * Binds a paired device's view to the conversation it should show, when the
	 * device has not chosen one itself.
	 *
	 * A device starts on the conversation the host has focused — the one the
	 * sidebar shows — when that conversation is shared, else on the newest
	 * shared conversation, so a device that just connected sees a conversation
	 * instead of a blank screen. Once the device picks a conversation of its own
	 * (`focusTask`, `newTask`, `showTaskWithId`) the binding belongs to the
	 * device and the host's focus never moves with it.
	 */
	ensureRemoteView(viewId: string | undefined): void {
		if (!isRemoteViewId(viewId) || !this.viewTaskIds || this.viewTaskIds.has(viewId)) {
			return
		}
		const candidate = this.defaultRemoteTaskId()
		if (candidate) {
			this.viewTaskIds.set(viewId, candidate)
		}
	}

	/** The conversation a device with no choice of its own should see. */
	private defaultRemoteTaskId(): string | undefined {
		const focused = this.focusedTask?.taskId
		if (focused && this.isRemoteControlEnabled(focused)) {
			return focused
		}
		const sessions = this.sessions.listSessions?.() ?? []
		for (let index = sessions.length - 1; index >= 0; index--) {
			if (this.isRemoteControlEnabled(sessions[index].sessionId)) {
				return sessions[index].sessionId
			}
		}
		return undefined
	}

	/**
	 * Re-binds every device view whose conversation is gone or no longer shared
	 * to a conversation the device may still see. A device looking at the
	 * conversation that was just closed (or un-shared) lands on the host's
	 * focused conversation when that one is shared, else on the newest shared
	 * one, instead of on a blank screen.
	 */
	private rebindRemoteViews(): void {
		if (!this.viewTaskIds) {
			return
		}
		const fallback = this.defaultRemoteTaskId()
		for (const viewId of [...this.viewTaskIds.keys()]) {
			if (!isRemoteViewId(viewId)) {
				continue
			}
			const bound = this.viewTaskIds.get(viewId)
			if (bound && this.runtimeFor(bound) && this.isRemoteControlEnabled(bound)) {
				continue
			}
			this.viewTaskIds.delete(viewId)
			if (fallback) {
				this.viewTaskIds.set(viewId, fallback)
			}
		}
	}

	// ---- Per-conversation remote control ----

	/**
	 * Whether paired remote devices may see and control a conversation. Off by
	 * default; each open tab carries its own switch (see `setRemoteControlEnabled`).
	 * Pass a task id for a specific tab, or omit it for the focused conversation.
	 */
	isRemoteControlEnabled(taskId?: string): boolean {
		const runtime = taskId ? this.runtimeFor(taskId) : this.focusedRuntime
		return runtime?.remoteControlEnabled === true
	}

	/** Conversations whose remote-control switch was on, as persisted across reloads. */
	private sharedRemoteTaskIds(): string[] {
		const ids = this.stateManager.getGlobalStateKey("remoteSharedTaskIds")
		return Array.isArray(ids) ? ids : []
	}

	private isTaskSharedWithRemote(taskId: string): boolean {
		return this.sharedRemoteTaskIds().includes(taskId)
	}

	/** Remembers (or forgets) a conversation's remote-control switch across window reloads. */
	private rememberRemoteShared(taskId: string, shared: boolean): void {
		const current = this.sharedRemoteTaskIds()
		if (current.includes(taskId) === shared) {
			return
		}
		const next = shared ? [...current, taskId].slice(-MAX_REMEMBERED_SHARED_TASKS) : current.filter((id) => id !== taskId)
		this.stateManager.setGlobalState("remoteSharedTaskIds", next)
	}

	/**
	 * Turns one conversation's remote-control switch on or off. Turning it on
	 * arms the remote bridge when nothing is listening yet; turning off the last
	 * shared conversation releases a bridge that only these switches had armed.
	 *
	 * Host-only: `TaskService.setTaskRemoteControl` is not in the remote
	 * allowlist, so a paired device can never share a conversation itself.
	 */
	async setRemoteControlEnabled(taskId: string | undefined, enabled: boolean): Promise<boolean> {
		const runtime = this.runtimeFor(taskId) ?? (taskId ? undefined : this.focusedRuntime)
		if (!runtime) {
			throw new Error("No open conversation to share with remote devices.")
		}
		if (runtime.remoteControlEnabled === enabled) {
			return enabled
		}
		if (enabled) {
			// Share nothing until the bridge is actually listening: a switch that
			// says "on" while nothing is reachable would be a lie.
			const result = await ensureRemoteControlArmed()
			if (!result.armed) {
				throw new Error(
					result.error ? `Remote control could not be armed: ${result.error}` : "Remote control could not be armed.",
				)
			}
		}
		runtime.remoteControlEnabled = enabled
		this.rememberRemoteShared(runtime.sessionId, enabled)
		if (!enabled) {
			// A device showing this conversation moves to one it may still see.
			this.rebindRemoteViews()
			await this.releaseRemoteControlIfUnused()
		}
		await this.postStateToWebview()
		return enabled
	}

	/**
	 * Re-arms the bridge for a conversation whose remote-control switch is on
	 * when its view is installed — a switch restored from a previous window, or
	 * one a paired device's request just turned on. A bridge that cannot come up
	 * turns the switch back off rather than claiming reachability.
	 */
	private rearmRestoredRemoteControl(runtime: SessionRuntime | undefined): void {
		if (!runtime?.remoteControlEnabled) {
			return
		}
		void ensureRemoteControlArmed().then((result) => {
			if (!result.armed && runtime.remoteControlEnabled) {
				runtime.remoteControlEnabled = false
				this.rememberRemoteShared(runtime.sessionId, false)
				void this.postStateToWebview()
			}
		})
	}

	/**
	 * Lets go of a bridge that only the conversation switches had armed once no
	 * open conversation is shared any more. A bridge the user armed explicitly is
	 * left alone (the remote module tracks that).
	 */
	private async releaseRemoteControlIfUnused(): Promise<void> {
		if ([...this.runtimes.values()].some((runtime) => runtime.remoteControlEnabled)) {
			return
		}
		await releaseRemoteControlArm()
	}

	/**
	 * Runs `fn` as a request that came from a paired remote device. A task such a
	 * request starts is shared with remote devices from the start: the user asked
	 * for it from the remote UI, so they must be able to drive it.
	 */
	async runRemoteOriginatedTask<T>(fn: () => Promise<T>): Promise<T> {
		this.remoteOriginatedTasks++
		try {
			return await fn()
		} finally {
			this.remoteOriginatedTasks--
		}
	}

	// ---- Mode switching ----

	async togglePlanActMode(modeToSwitchTo: Mode, chatContent?: ChatContent): Promise<boolean> {
		return this.mode.togglePlanActMode(modeToSwitchTo, chatContent)
	}

	// ---- Telemetry ----

	async updateTelemetrySetting(telemetrySetting: TelemetrySetting): Promise<void> {
		setTelemetryOptOutGlobally(telemetrySetting === "disabled")
		// Mirror to StateManager for existing VS Code services during the transition.
		this.stateManager.setGlobalState("telemetrySetting", telemetrySetting)
		await this.postStateToWebview()
	}

	// ---- Auth callbacks ----

	async handleSignOut(): Promise<void> {
		const sessionProviderId = this.getSessionProviderId() ?? this.getActiveProviderId()
		// Capture before deauth nulls the auth info, so the per-org config cache
		// (which can hold enterprise secrets) is actually deleted on sign-out.
		const organizationId = this.authService.getActiveOrganizationId() ?? undefined
		await this.taskControl.cancelClineTaskOnSignOut(isClineManagedProvider(sessionProviderId))
		await this.authService.handleDeauth(LogoutReason.USER_INITIATED)
		// Invalidate BEFORE clearing: a refresh that already fetched under the
		// signed-in identity must not republish the policy (and re-create the
		// secret-bearing caches) after the clear. The clear itself runs under the
		// same publication lock refreshes use, so it cannot interleave either.
		this.remoteConfigRefreshCoordinator.invalidate()
		await clearSdkRemoteConfig(this, {
			workspacePath: await this.getRemoteConfigWorkspacePath(),
			organizationId,
		})
		await this.postStateToWebview()
	}

	async handleOcaSignOut(): Promise<void> {
		await this.ocaAuthService.handleDeauth(LogoutReason.USER_INITIATED)
		await this.postStateToWebview()
	}

	async handleAuthCallback(customToken: string, provider: string | null = null): Promise<void> {
		await this.authService.handleAuthCallback(customToken, provider ?? "cline")
		// Fetch remote config immediately after login so enterprise policies
		// (provider lockdown, MCP servers, OTel, etc.) are applied right away.
		await this.refreshRemoteConfig()
		await this.postStateToWebview()
	}

	async handleOcaAuthCallback(code: string, state: string): Promise<void> {
		await this.ocaAuthService.handleAuthCallback(code, state)
		await this.postStateToWebview()
	}

	// ---- Provider auth callbacks ----

	private persistProviderApiKeyFromState(provider: string): void {
		const providerId = parseProviderId(provider)
		const apiKey = this.providerConfigStore.read(providerId).apiKey

		if (!apiKey) {
			Logger.warn(`[SdkController] No API key found after ${provider} auth callback`)
			return
		}

		this.providerConfigStore.write(providerId, { apiKey })
	}

	async handleOpenRouterCallback(code: string): Promise<void> {
		await this.authService.handleOpenRouterCallback(code)
		this.persistProviderApiKeyFromState("openrouter")
		await this.postStateToWebview()
	}

	async handleRequestyCallback(code: string): Promise<void> {
		await this.authService.handleRequestyCallback(code)
		this.persistProviderApiKeyFromState("requesty")
		await this.postStateToWebview()
	}

	async handleHicapCallback(code: string): Promise<void> {
		await this.authService.handleHicapCallback(code)
		this.persistProviderApiKeyFromState("hicap")
		await this.postStateToWebview()
	}

	async getTaskHistory(request: GetTaskHistoryRequest): Promise<TaskHistoryArray> {
		const { favoritesOnly, currentWorkspaceOnly, searchQuery, sortBy } = request
		const limit = request.limit > 0 ? Math.min(request.limit, 100) : 50
		const offset = request.offset > 0 ? request.offset : 0
		const workspacePath = currentWorkspaceOnly ? await this.getWorkspaceRoot() : undefined
		const sessionHistory = await this.taskHistory.listHistory({ hydrate: false, limit: limit + 1, offset })

		let filteredTasks = sessionHistory.filter((item) => {
			const ts = dateStringToTimestamp(item.updatedAt ?? item.endedAt ?? item.startedAt)
			const task = metadataString(item.metadata, "title") ?? item.prompt ?? ""

			if (!ts || !task) {
				return false
			}

			const isFavorited =
				metadataBoolean(item.metadata, "isFavorited") ?? metadataBoolean(item.metadata, "is_favorited") ?? false
			if (favoritesOnly && !isFavorited) {
				return false
			}

			if (currentWorkspaceOnly && workspacePath) {
				const sessionWorkspacePath = item.cwd ?? item.workspaceRoot
				if (!sessionWorkspacePath || !arePathsEqual(sessionWorkspacePath, workspacePath)) {
					return false
				}
			}

			return true
		})

		if (searchQuery) {
			const query = searchQuery.toLowerCase()
			filteredTasks = filteredTasks.filter((item) => {
				const task = metadataString(item.metadata, "title") ?? item.prompt ?? ""
				return task.toLowerCase().includes(query)
			})
		}

		filteredTasks.sort((a, b) => {
			switch (sortBy) {
				case "oldest":
					return (
						dateStringToTimestamp(a.updatedAt ?? a.endedAt ?? a.startedAt) -
						dateStringToTimestamp(b.updatedAt ?? b.endedAt ?? b.startedAt)
					)
				case "mostExpensive":
					return (metadataNumber(b.metadata, "totalCost") ?? 0) - (metadataNumber(a.metadata, "totalCost") ?? 0)
				case "mostTokens":
					return (
						(metadataNumber(b.metadata, "tokensIn") ?? 0) +
						(metadataNumber(b.metadata, "tokensOut") ?? 0) +
						(metadataNumber(b.metadata, "cacheWrites") ?? 0) +
						(metadataNumber(b.metadata, "cacheReads") ?? 0) -
						((metadataNumber(a.metadata, "tokensIn") ?? 0) +
							(metadataNumber(a.metadata, "tokensOut") ?? 0) +
							(metadataNumber(a.metadata, "cacheWrites") ?? 0) +
							(metadataNumber(a.metadata, "cacheReads") ?? 0))
					)
				default:
					return (
						dateStringToTimestamp(b.updatedAt ?? b.endedAt ?? b.startedAt) -
						dateStringToTimestamp(a.updatedAt ?? a.endedAt ?? a.startedAt)
					)
			}
		})

		const hasMore = sessionHistory.length > limit
		const tasks = filteredTasks.slice(0, limit).map((item) => {
			const metadata = item.metadata
			return {
				id: item.sessionId,
				task: formatDisplayUserInput(metadataString(metadata, "title") ?? item.prompt ?? ""),
				ts: dateStringToTimestamp(item.updatedAt ?? item.endedAt ?? item.startedAt),
				isFavorited: metadataBoolean(metadata, "isFavorited") ?? metadataBoolean(metadata, "is_favorited") ?? false,
				size: metadataNumber(metadata, "size") ?? 0,
				totalCost: metadataNumber(metadata, "totalCost") ?? 0,
				tokensIn: metadataNumber(metadata, "tokensIn") ?? 0,
				tokensOut: metadataNumber(metadata, "tokensOut") ?? 0,
				cacheWrites: metadataNumber(metadata, "cacheWrites") ?? 0,
				cacheReads: metadataNumber(metadata, "cacheReads") ?? 0,
				modelId: item.model || metadataString(metadata, "modelId") || "",
				apiProvider: item.provider ?? "",
				isLegacy:
					metadataBoolean(metadata, "legacyTask") === true ||
					metadataBoolean(metadata, "migratedFromLegacyTask") === true,
			}
		})

		if (offset === 0 && !favoritesOnly && this.task?.taskId && !tasks.some((task) => task.id === this.task?.taskId)) {
			const taskMessage = this.task.messageStateHandler
				.getClineMessages()
				.find((message) => message.type === "say" && message.say === "task" && message.text)
			const matchesSearch = !searchQuery || taskMessage?.text?.toLowerCase().includes(searchQuery.toLowerCase())
			if (taskMessage?.text && matchesSearch) {
				tasks.unshift({
					id: this.task.taskId,
					task: formatDisplayUserInput(taskMessage.text),
					ts: taskMessage.ts || Date.now(),
					isFavorited: false,
					size: 0,
					totalCost: 0,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					modelId: this.task.api?.getModel?.().id ?? "",
					apiProvider: "",
					isLegacy: false,
				})
			}
		}

		return TaskHistoryArray.create({ tasks: tasks.slice(0, limit), hasMore })
	}

	invalidateTaskHistoryCache(): void {
		this.taskHistory.invalidateCache()
	}

	async exportTaskWithId(id: string): Promise<void> {
		const taskDirPath = await this.taskHistory.getTaskDirPath(id)
		if (!taskDirPath) {
			throw new Error(`Task not found in history: ${id}`)
		}

		await fs.access(taskDirPath)
		Logger.log(`[EXPORT] Opening task directory: ${taskDirPath}`)
		const open = (await import("open")).default
		await open(taskDirPath)
	}

	async deleteTaskFromState(id: string): Promise<HistoryItem[]> {
		this.rememberRemoteShared(id, false)
		return this.taskHistory.deleteTaskFromState(id)
	}

	async deleteAllTaskHistory(): Promise<DeleteAllTaskHistoryCount> {
		await this.clearTask()

		const taskHistory = await this.taskHistory.listHistory({ hydrate: false })

		const userChoice = (
			await HostProvider.window.showMessage(
				ShowMessageRequest.create({
					type: ShowMessageType.WARNING,
					message: "What would you like to delete?",
					options: {
						modal: true,
						items: ["Delete All Except Favorites", "Delete Everything"],
					},
				}),
			)
		).selectedOption

		if (userChoice === undefined) {
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
		}

		if (userChoice === "Delete All Except Favorites") {
			const hasFavoritedTasks = taskHistory.some(
				(task) =>
					metadataBoolean(task.metadata, "isFavorited") ?? metadataBoolean(task.metadata, "is_favorited") ?? false,
			)

			if (hasFavoritedTasks) {
				const tasksDeleted = await this.taskHistory.deleteAllTaskHistory({
					preserveFavorites: true,
				})
				await this.postStateToWebview()
				return DeleteAllTaskHistoryCount.create({ tasksDeleted })
			}

			const answer = (
				await HostProvider.window.showMessage({
					type: ShowMessageType.WARNING,
					message: "No favorited tasks found. Would you like to delete all tasks anyway?",
					options: {
						modal: true,
						items: ["Delete All Tasks"],
					},
				})
			).selectedOption

			if (answer === undefined) {
				return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
			}
		}

		const tasksDeleted = await this.taskHistory.deleteAllTaskHistory()
		await this.postStateToWebview()
		return DeleteAllTaskHistoryCount.create({ tasksDeleted })
	}

	async updateTaskHistory(item: HistoryItem): Promise<HistoryItem[]> {
		return this.taskHistory.updateTaskHistory(item)
	}

	async toggleTaskFavorite(taskId: string, isFavorited: boolean): Promise<void> {
		const historyItem = await this.taskHistory.findHistoryItem(taskId)
		if (!historyItem) {
			Logger.log(`[toggleTaskFavorite] Task not found in history: ${taskId}`)
			return
		}

		await this.taskHistory.updateTaskHistory({
			...historyItem,
			isFavorited,
		})
		await this.postStateToWebview()
	}

	// ---- Background command state ----

	updateBackgroundCommandState(running: boolean, taskId?: string): void {
		this.backgroundCommandRunning = running
		this.backgroundCommandTaskId = taskId
	}

	// ---- State management ----

	/**
	 * Request a webview state update.
	 *
	 * Callers fire this very frequently (notably the session event coordinator,
	 * once per streamed message/turn boundary), and each rebuild walks the full
	 * task history. StatePostDebouncer coalesces bursts into a single trailing
	 * rebuild to avoid hammering the extension host. The returned promise
	 * resolves once a snapshot reflecting this request has been shipped, or
	 * rejects if that rebuild failed.
	 */
	postStateToWebview(): Promise<void> {
		if (this.isDisposed) {
			return Promise.resolve()
		}
		// Scheduled from a panel's request — or from the session it started — the
		// debounce timer would inherit that view's context, and the snapshot it
		// builds would be the panel's conversation handed to the sidebar and
		// paired devices as their own. The default view's snapshot is built here;
		// each panel's own is built per view by the state stream (see
		// subscribeToState).
		return this.runInDefaultView(() => this.statePostDebouncer.post())
	}

	/** Build the current ExtensionState and push it to the webview immediately. */
	private async flushStateToWebview(): Promise<void> {
		// Import dynamically to avoid circular deps
		const { sendStateUpdate } = await import("@core/controller/state/subscribeToState")
		// Every tab and focus change reaches the webview through here, so this is
		// where the open conversations are remembered for the next window reload.
		await this.rememberOpenTabs()
		const state = await this.getStateToPostToWebview()
		await sendStateUpdate(state)
	}

	/**
	 * Reset the message translator's streaming state AND bump the conversation/replica fence
	 * (epoch). Called at every conversation boundary (task start/clear, history open, reinit,
	 * mode rebuild, new-session follow-up). Bumping the epoch BEFORE the new state is pushed
	 * means any straggler message/state from the previous task or render carries an older epoch
	 * and is dropped by the webview. Order matters: bump synchronously here, before any await.
	 *
	 * Only the FOCUSED session's translator is reset: a background tab's streaming state must
	 * survive another tab's boundary. The fence is process-wide (the webview keeps one
	 * high-water epoch for the transcript it shows), so a focus switch between tabs bumps it
	 * too — see focusTask — which makes the webview replace its transcript wholesale.
	 */
	resetMessageTranslatorAndFence(): void {
		this.messageTranslatorState.reset()
		this.messageTranslatorState.subagentRegistry.clear()
		this.messageTranslatorState.agentBus.clear()
		this.messageTranslatorState.getMinter().bumpEpoch()
	}

	/**
	 * Per-subagent run registry (Agent map + `StateService.getSubagentRun`).
	 * Exposed so gRPC handlers can read individual runs.
	 */
	get subagentRegistry(): SubagentRegistry {
		return this.messageTranslatorState.subagentRegistry
	}

	/**
	 * Conversation/replica fence stamped on the current transcript (see
	 * MessageIdMinter.epoch). Exposed so gRPC handlers such as getTaskMessages
	 * can report which epoch the messages they return belong to.
	 */
	get currentMessageEpoch(): number {
		return this.messageTranslatorState.getMinter().epoch
	}

	async getStateToPostToWebview(snapshotAttempt = 0): Promise<ExtensionState> {
		// Build the base ExtensionState from StateManager, then layer the SDK's
		// task history on top.
		try {
			const snapshotTask = this.task
			const snapshotSession = this.sessions.getActiveSession()
			const snapshotEpoch = this.messageTranslatorState.getMinter().epoch
			syncTelemetrySettingFromSharedGlobalSettings(this.stateManager)
			const { getStateToPostToWebview: buildBaseState } = await import("@core/controller/state/getStateToPostToWebview")
			const { STATE_INLINE_LIMIT_BYTES } = await import("@core/controller/state/state-envelope")
			const state = await buildBaseState({
				task: snapshotTask,
				stateManager: this.stateManager,
				mcpHub: this.mcpHub,
				backgroundCommandRunning: this.backgroundCommandRunning,
				backgroundCommandTaskId: this.backgroundCommandTaskId,
				foregroundCommandRunning: this.foregroundCommands.isRunning,
				isRemoteConfigAvailable: this.isRemoteConfigAvailable,
				currentRemoteConfigRevision: this.currentRemoteConfigRevision,
				// Without this the webview always receives workspaceRoots: [] on the
				// SDK path (classic Controller exposes a public workspaceManager;
				// SdkController builds one lazily). The task-header working-directory
				// badge and anything else keyed on workspaceRoots depend on it.
				workspaceManager: await this.ensureWorkspaceManager(),
				// Keep the pushed snapshot small: when the transcript would push the
				// serialized state past the inline budget it is omitted and the webview
				// fetches it with getTaskMessages (see state-envelope.ts).
				inlineMessageBudgetBytes: STATE_INLINE_LIMIT_BYTES,
			})
			const sdkTaskHistory = (await this.taskHistory.listHistory({ limit: 100, hydrate: false }))
				.map(sessionHistoryRecordToHistoryItem)
				.filter((item) => item.ts && item.task)
				.sort((a, b) => b.ts - a.ts)
			const legacyTaskHistory = state.taskHistory ?? []
			const mergedTaskHistoryById = new Map<string, HistoryItem>()

			// Keep the SDK records authoritative for migrated/new tasks, but append
			// legacy persisted history so pre-migration tasks still appear in the UI.
			for (const item of legacyTaskHistory) {
				mergedTaskHistoryById.set(item.id, item)
			}
			for (const item of sdkTaskHistory) {
				mergedTaskHistoryById.set(item.id, item)
			}

			// A just-started task may not be visible in SDK persisted history yet (the
			// history adapter can lag behind the active in-memory TaskProxy). Classic
			// state included the current task immediately, and the testing platform
			// asserts that taskHistory reflects newTask before the model turn completes.
			if (snapshotTask?.taskId && !mergedTaskHistoryById.has(snapshotTask.taskId)) {
				const taskMessage = snapshotTask.messageStateHandler
					.getClineMessages()
					.find((message) => message.type === "say" && message.say === "task" && message.text)
				if (taskMessage?.text) {
					mergedTaskHistoryById.set(snapshotTask.taskId, {
						id: snapshotTask.taskId,
						ts: taskMessage.ts || Date.now(),
						task: taskMessage.text,
						tokensIn: 0,
						tokensOut: 0,
						cacheWrites: 0,
						cacheReads: 0,
						totalCost: 0,
						modelId: snapshotTask.api?.getModel?.().id,
						cwdOnTaskInitialization: await this.getWorkspaceRoot(),
					})
				}
			}

			const processedTaskHistory = Array.from(mergedTaskHistoryById.values())
				.filter((item) => item.ts && item.task)
				.sort((a, b) => b.ts - a.ts)
				.slice(0, 100)

			let queuedPrompts: ExtensionState["queuedPrompts"] = []
			if (snapshotSession) {
				try {
					queuedPrompts = await snapshotSession.sdkHost.pendingPrompts("list", { sessionId: snapshotSession.sessionId })
				} catch (error) {
					Logger.error("[SdkController] Failed to list pending prompts for webview state:", error)
				}
			}

			const untrustedWorkspacePath = await this.getUntrustedWorkspacePath()

			// Stamp the snapshot with the current epoch and a fresh monotonic version, sampled
			// from the SAME counter that stamps messages. This lets the webview ignore stale
			// out-of-order state pushes and fence traffic from a previous task/render. Sampled
			// synchronously here (no await between sampling and return).
			const minter = this.messageTranslatorState.getMinter()
			// The transcript was copied before the awaits above. A snapshot stamped with a
			// newer epoch than its messages replaces the webview's transcript wholesale, and
			// messages appended at the old epoch after the copy would never arrive: the
			// webview drops their partial-stream copies as stale and a later snapshot only
			// merges. Rebuild once so the transcript and the stamp come from the same epoch.
			if (
				this.task !== snapshotTask ||
				this.sessions.getActiveSession() !== snapshotSession ||
				minter.epoch !== snapshotEpoch
			) {
				if (snapshotAttempt === 0) {
					return this.getStateToPostToWebview(1)
				}
				throw new Error("Task changed while building webview state")
			}
			return {
				...state,
				untrustedWorkspacePath,
				currentTaskItem: snapshotTask?.taskId
					? processedTaskHistory.find((item) => item.id === snapshotTask.taskId)
					: undefined,
				taskHistory: processedTaskHistory,
				turnState: this.turnStateTracker.get(),
				queuedPrompts,
				// Single-session test doubles call this method through the prototype on a
				// plain object, so the tab list may not exist there.
				openTasks: this.listOpenTasks?.() ?? [],
				stateVersion: minter.nextSeq(),
				epoch: minter.epoch,
				subagentRuns: this.messageTranslatorState.subagentRegistry.summaries(),
				agents: this.messageTranslatorState.agentBus.snapshots(),
			}
		} catch (error) {
			Logger.error("[SdkController] Failed to get state for webview:", error)
			throw error
		}
	}

	// ---- Terminal settings ----

	/**
	 * Apply the user's terminal settings from StateManager to a terminal manager.
	 * Called once when the lazy terminal manager is first created, and can be
	 * called again when settings change at runtime.
	 */
	applyTerminalSettings(terminalManager: VscodeTerminalManager): void {
		const shellIntegrationTimeout = this.stateManager.getGlobalSettingsKey("shellIntegrationTimeout")
		if (shellIntegrationTimeout !== undefined) {
			terminalManager.setShellIntegrationTimeout(Number(shellIntegrationTimeout))
		}

		const terminalReuseEnabled = this.stateManager.getGlobalStateKey("terminalReuseEnabled")
		if (terminalReuseEnabled !== undefined) {
			terminalManager.setTerminalReuseEnabled(!!terminalReuseEnabled)
		}

		const defaultTerminalProfile = this.stateManager.getGlobalSettingsKey("defaultTerminalProfile")
		if (defaultTerminalProfile !== undefined && defaultTerminalProfile !== "") {
			terminalManager.setDefaultTerminalProfile(String(defaultTerminalProfile))
		}

		Logger.log(
			`[SdkController] Applied terminal settings: profile=${defaultTerminalProfile ?? "default"}, ` +
				`timeout=${shellIntegrationTimeout ?? 4000}, reuse=${terminalReuseEnabled ?? true}`,
		)
	}

	/**
	 * Get the terminal manager instance (if created).
	 * Used by updateSettings handlers to apply runtime changes.
	 */
	get terminalManager(): VscodeTerminalManager | undefined {
		return this._terminalManager
	}

	// ---- Workspace (kept from classic) ----

	private _workspaceManager?: WorkspaceRootManager
	private _workspaceManagerPathsKey?: string

	async ensureWorkspaceManager(): Promise<WorkspaceRootManager | undefined> {
		try {
			const { paths } = await HostProvider.workspace.getWorkspacePaths({})
			// When no workspace folder is open, fall back to the active session's
			// working directory (if known) or the shared chat workspace, the same
			// root getWorkspaceRoot() gives sessions. The legacy Controller always
			// seeded its manager with a fallback root (setupWorkspaceManager →
			// getCwd(getDesktopDir())), so @-mention file search kept working in
			// an empty window; returning undefined here instead made searchFiles
			// emit task.mention_failed (workspace_unavailable) with zero results.
			const validPaths = resolveWorkspaceManagerPaths(
				paths,
				this.lastKnownWorkspaceRoot ?? (await this.getNoWorkspaceFallback()),
			)
			if (validPaths.length === 0) {
				return undefined
			}
			// Rebuild only when the set of workspace folders changes
			const pathsKey = JSON.stringify(validPaths)
			if (!this._workspaceManager || this._workspaceManagerPathsKey !== pathsKey) {
				this._workspaceManager = await WorkspaceRootManager.fromPaths(validPaths)
				this._workspaceManagerPathsKey = pathsKey
			}
			return this._workspaceManager
		} catch (error) {
			Logger.warn("[SdkController] Failed to build workspace manager:", error)
			return undefined
		}
	}
}
