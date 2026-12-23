import { XIcon } from "lucide-react"
import type React from "react"
import { useEffect } from "react"
import { useRemark } from "react-remark"
import { Button } from "@/components/ui/button"

interface BannerActions {
	label: string
	onClick: () => void
	disabled?: boolean
}

export interface BannerData {
	id: string
	icon?: React.ReactNode
	title: string
	description: string | React.ReactNode
	actions?: BannerActions[]
	onDismiss?: () => void
}

interface WelcomePromoProps {
	banners: BannerData[]
}

/** Markdown body of one promo card, rendered the same way the old carousel did. */
const PromoDescription: React.FC<{ description: BannerData["description"] }> = ({ description }) => {
	const [markdownContent, setMarkdown] = useRemark()

	useEffect(() => {
		setMarkdown(typeof description === "string" ? description : "")
	}, [description, setMarkdown])

	if (typeof description !== "string") {
		return <div className="mt-0.5 text-xs text-description leading-relaxed">{description}</div>
	}
	return (
		<div className="mt-0.5 text-xs text-description [&_p]:my-0 [&_p]:line-clamp-none [&_p]:text-xs [&_p]:leading-relaxed [&_a]:hover:underline">
			{markdownContent}
		</div>
	)
}

/**
 * Announcements on the welcome screen as quiet, dismissible cards under the
 * recent-sessions list — the same single-card shape the paired remote UI and
 * Claude Code use, instead of the auto-rotating carousel with page arrows.
 */
export function WelcomePromo({ banners }: WelcomePromoProps) {
	if (banners.length === 0) {
		return null
	}
	return (
		<div className="mt-6 flex flex-col gap-2">
			{banners.map((banner) => (
				<div
					className="relative rounded-xl border border-border-panel bg-muted px-4 py-3 pr-10"
					data-testid="welcome-promo"
					key={banner.id}>
					{banner.onDismiss && (
						<Button
							aria-label="Dismiss announcement"
							className="absolute top-2.5 right-2.5 text-description hover:text-foreground"
							data-testid="promo-dismiss-button"
							onClick={(e) => {
								e.stopPropagation()
								banner.onDismiss?.()
							}}
							size="icon"
							type="button"
							variant="icon">
							<XIcon className="size-3.5" />
						</Button>
					)}
					<div className="flex items-center gap-2 text-sm font-semibold text-foreground">
						{banner.icon && <span className="shrink-0">{banner.icon}</span>}
						{banner.title}
					</div>
					<PromoDescription description={banner.description} />
					{banner.actions?.length ? (
						<div className="mt-2.5 flex flex-wrap gap-2">
							{banner.actions.map((action) => (
								<Button
									disabled={action.disabled}
									key={action.label}
									onClick={action.onClick}
									size="sm"
									type="button">
									{action.label}
								</Button>
							))}
						</div>
					) : null}
				</div>
			))}
		</div>
	)
}
