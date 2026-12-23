import { type MouseEvent, useCallback, useRef, useState } from "react"

export interface QuoteSelectionState {
	visible: boolean
	top: number
	left: number
	selectedText: string
}

const HIDDEN: QuoteSelectionState = { visible: false, top: 0, left: 0, selectedText: "" }

/**
 * Text-selection quoting, the same gesture ChatRow supports: selecting text in
 * a prose row floats a Quote button above the selection; clicking it hands the
 * selected text to the composer through `onSetQuote`.
 */
export function useQuoteSelection(onSetQuote?: (text: string) => void) {
	const [state, setState] = useState<QuoteSelectionState>(HIDDEN)
	const contentRef = useRef<HTMLDivElement>(null)

	const handleMouseUp = useCallback((event: MouseEvent<HTMLDivElement>) => {
		const target = event.target as Element | null
		const isClickOnButton = !!target?.closest(".quote-button-class")
		// The browser updates the selection after mouseup, so read it on the next tick.
		setTimeout(() => {
			const selection = window.getSelection()
			const selectedText = selection?.toString().trim() ?? ""
			const container = contentRef.current
			if (selectedText && container && selection && selection.rangeCount > 0 && !selection.isCollapsed) {
				const rangeRect = selection.getRangeAt(0).getBoundingClientRect()
				const containerRect = container.getBoundingClientRect()
				const tolerance = 5
				const within =
					rangeRect.top >= containerRect.top &&
					rangeRect.left >= containerRect.left &&
					rangeRect.bottom <= containerRect.bottom + tolerance &&
					rangeRect.right <= containerRect.right
				if (within) {
					setState({
						visible: true,
						top: rangeRect.top - containerRect.top - 30 - 5,
						left: Math.max(0, rangeRect.left - containerRect.left),
						selectedText,
					})
					return
				}
			}
			if (!isClickOnButton) {
				setState(HIDDEN)
			}
		}, 0)
	}, [])

	const quote = useCallback(() => {
		onSetQuote?.(state.selectedText)
		window.getSelection()?.removeAllRanges()
		setState(HIDDEN)
	}, [onSetQuote, state.selectedText])

	return { contentRef, handleMouseUp, quoteState: state, quote }
}
