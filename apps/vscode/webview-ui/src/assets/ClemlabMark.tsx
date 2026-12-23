import type { SVGProps } from "react"

/**
 * The Clemlab Code mark: a lab flask holding code brackets, the same artwork as
 * `assets/icons/clemlab-code.svg` (the extension icon). Strokes inherit
 * `currentColor`, so the welcome screen tints it with the brand crimson
 * (`text-brand`) instead of hard-coding the icon's own colours.
 */
const ClemlabMark = (props: SVGProps<SVGSVGElement>) => (
	<svg
		fill="none"
		role="img"
		stroke="currentColor"
		strokeLinecap="round"
		strokeLinejoin="round"
		strokeWidth={1.5}
		viewBox="0 0 24 24"
		xmlns="http://www.w3.org/2000/svg"
		{...props}>
		<title>Clemlab Code</title>
		<path d="M9 2.75h6" />
		<path d="M10.25 2.75v5.4L4.9 17.3A2.1 2.1 0 0 0 6.78 20.5h10.44a2.1 2.1 0 0 0 1.88-3.2l-5.35-9.15v-5.4" />
		<path d="M7.6 15.1h8.8" />
		<path d="M10.9 11.6l-1.5 1.6 1.5 1.6" />
		<path d="M13.1 11.6l1.5 1.6-1.5 1.6" />
	</svg>
)

export default ClemlabMark
