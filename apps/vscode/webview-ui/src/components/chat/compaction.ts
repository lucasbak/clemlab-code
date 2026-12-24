import type { ClineCompactionInfo } from "@shared/ExtensionMessage"

/** Mirrors the CLI's formatTokenCount (apps/cli/src/tui/utils/compaction-status.ts). */
export function formatTokenCount(count: number): string {
	if (count < 1_000) {
		return `${count}`
	}
	if (count < 1_000_000) {
		return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`
	}
	return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
}

export function parseCompactionInfo(text: string | undefined): ClineCompactionInfo | undefined {
	if (!text) {
		return undefined
	}
	try {
		const parsed = JSON.parse(text)
		if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
			return parsed as ClineCompactionInfo
		}
	} catch {
		// Fall through to undefined for malformed payloads.
	}
	return undefined
}

/**
 * Mirrors the CLI's formatCompactionDividerLabel wording for product
 * consistency. Only a completed compaction carries counters; every other
 * status names itself so a divider never renders placeholder `?` counts.
 */
export function formatCompactionLabel(info: ClineCompactionInfo): string {
	const overflowRecovery = info.mode === "overflow_recovery"
	if (info.status === "started") {
		if (overflowRecovery) {
			return "Compacting context to fit the model window"
		}
		return info.mode === "manual" ? "Compacting context" : "Auto compacting context"
	}
	if (info.status === "failed") {
		return "Compaction failed"
	}
	if (info.status === "cancelled") {
		return "Compaction cancelled"
	}
	if (info.status === "skipped") {
		// The provider already rejected the request, so a skip here means the
		// turn cannot continue — it must not read like a routine no-op.
		return overflowRecovery ? "Context overflow recovery could not compact" : "Compaction skipped"
	}
	const parts: string[] = [
		info.mode === "manual"
			? "Context compacted (manual)"
			: overflowRecovery
				? "Context compacted (overflow recovery)"
				: "Context compacted",
	]
	if (typeof info.tokensBefore === "number" && typeof info.tokensAfter === "number") {
		parts.push(`${formatTokenCount(info.tokensBefore)} → ${formatTokenCount(info.tokensAfter)} tokens`)
	}
	if (typeof info.messagesBefore === "number" && typeof info.messagesAfter === "number") {
		parts.push(`${info.messagesBefore} → ${info.messagesAfter} messages`)
	}
	return parts.join(" · ")
}
