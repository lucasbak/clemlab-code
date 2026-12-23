import { EmptyRequest } from "@shared/proto/cline/common"
import ClemlabMark from "@/assets/ClemlabMark"
import { UiServiceClient } from "@/services/grpc-client"

interface HomeHeaderProps {
	shouldShowQuickWins?: boolean
}

/**
 * The welcome screen's masthead: the Clemlab mark beside the product name,
 * centred over the recent-sessions list. Sized like the paired remote UI's
 * empty state so both surfaces read as the same app — a small mark and a
 * wordmark instead of the old full-bleed logo and "What can I do for you?".
 */
const HomeHeader = ({ shouldShowQuickWins = false }: HomeHeaderProps) => {
	const handleTakeATour = async () => {
		try {
			await UiServiceClient.openWalkthrough(EmptyRequest.create())
		} catch (error) {
			console.error("Error opening walkthrough:", error)
		}
	}

	return (
		<div className="flex flex-col items-center mb-7">
			<div className="flex items-center gap-2.5 text-foreground">
				<ClemlabMark className="size-8 shrink-0 text-brand" data-testid="welcome-mark" />
				<span className="text-[26px] font-semibold leading-none tracking-tight">Clemlab Code</span>
			</div>
			{shouldShowQuickWins && (
				<button
					className="mt-5 flex items-center gap-2 px-4 py-1.5 rounded-full border border-border-panel bg-transparent hover:bg-list-hover transition-colors duration-150 ease-in-out text-description hover:text-foreground text-xs font-medium cursor-pointer"
					onClick={handleTakeATour}
					type="button">
					Take a Tour
					<span className="codicon codicon-play scale-90" />
				</button>
			)}
		</div>
	)
}

export default HomeHeader
