import { memo } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

interface MarkdownProps {
	text: string
}

/**
 * Markdown renderer for assistant text, as in the paired remote UI.
 * `react-markdown` builds React elements (no `dangerouslySetInnerHTML`) and
 * ignores raw HTML unless rehype-raw is added, so transcript content cannot
 * inject markup. Memoized on `text`: parsing markdown is the most expensive
 * thing a transcript row does, and rows re-render on every streamed partial.
 */
export const Markdown = memo(function Markdown({ text }: MarkdownProps) {
	return (
		<div className="md">
			<ReactMarkdown
				components={{
					a: ({ href, children }) => (
						<a href={href} rel="noreferrer noopener" target="_blank">
							{children}
						</a>
					),
					// Wide GFM tables scroll inside their own box instead of widening
					// the transcript.
					table: ({ children }) => (
						<div className="md-table-scroll">
							<table>{children}</table>
						</div>
					),
				}}
				remarkPlugins={[remarkGfm]}>
				{text}
			</ReactMarkdown>
		</div>
	)
})
