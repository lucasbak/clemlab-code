import { ZapIcon } from "lucide-react"
import { useRef, useState } from "react"
import { useClickAway } from "react-use"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import AutoApproveModal from "./auto-approve-menu/AutoApproveModal"
import { ACTION_METADATA } from "./auto-approve-menu/constants"

/**
 * Compact replacement for the footer `AutoApproveBar`: shows how many actions are
 * auto-approved and opens the same `AutoApproveModal` menu as a popover above the
 * chip. Cloud sessions hide the chip (they always auto-approve).
 */
export const AutoApproveChip = () => {
	const { autoApprovalSettings } = useExtensionState()
	const [isModalVisible, setIsModalVisible] = useState(false)
	const wrapperRef = useRef<HTMLDivElement>(null)
	const buttonRef = useRef<HTMLDivElement>(null)

	useClickAway(wrapperRef, (event) => {
		if (buttonRef.current?.contains(event.target as Node)) {
			return
		}
		setIsModalVisible(false)
	})

	const enabledCount = Object.values(autoApprovalSettings.actions).filter(Boolean).length

	return (
		<div className="relative inline-flex" ref={wrapperRef}>
			<div ref={buttonRef}>
				<button
					aria-expanded={isModalVisible}
					aria-label="Auto-approve settings"
					className={cn(
						"inline-flex items-center gap-1 h-5 px-1.5 rounded-full border text-xs whitespace-nowrap cursor-pointer transition-colors",
						isModalVisible || enabledCount > 0
							? "border-brand/40 bg-brand-soft text-foreground"
							: "border-border-panel bg-transparent text-description hover:text-foreground",
					)}
					data-testid="auto-approve-chip"
					onClick={() => setIsModalVisible((prev) => !prev)}
					title={enabledCount > 0 ? `${enabledCount} actions auto-approved` : "Auto-approve is off"}
					type="button">
					<ZapIcon className="size-2.5" />
					<span>{enabledCount > 0 ? `Auto · ${enabledCount}` : "Auto"}</span>
				</button>
			</div>
			{isModalVisible && (
				<div
					className="absolute bottom-full left-0 z-30 mb-1 w-72 max-w-[calc(100vw-2rem)] rounded-md border border-border-panel bg-(--vscode-sidebar-background) shadow-lg"
					data-testid="auto-approve-chip-panel">
					<AutoApproveModal
						ACTION_METADATA={ACTION_METADATA}
						buttonRef={buttonRef}
						isVisible={isModalVisible}
						setIsVisible={setIsModalVisible}
					/>
				</div>
			)}
		</div>
	)
}
