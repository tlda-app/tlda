/**
 * Anchor index and navigation callbacks.
 * Built during SVG loading so cross-page links can be resolved.
 */

export interface AnchorEntry {
  pageShapeId: string
  // view element's viewBox attribute gives us the scroll target
  viewBox?: string
}
export const anchorIndex = new Map<string, AnchorEntry>()

// Callback for cross-page navigation — set by SvgDocument
// anchorId is the <view> element ID (e.g. "loc84"), title is xlink:title (e.g. "equation.28")
export type NavigateToAnchor = (anchorId: string, title: string, targetName?: string) => boolean
let navigateToAnchor: NavigateToAnchor | null = null
export function setNavigateToAnchor(fn: NavigateToAnchor | null) {
  navigateToAnchor = fn
}
export function getNavigateToAnchor() { return navigateToAnchor }

// Pages load as they near the viewport, so a link to a page the reader has not
// reached names a <view> that is not indexed yet. Set by SvgDocument: reads
// the <view> anchors of the pages not yet fetched.
let indexDeferredAnchors: (() => Promise<void>) | null = null
export function setIndexDeferredAnchors(fn: (() => Promise<void>) | null) {
  indexDeferredAnchors = fn
}
export function getIndexDeferredAnchors() { return indexDeferredAnchors }

// Callback for Cmd-click → open source in editor (set by SvgDocument)
// shapeId identifies which page was clicked, clickY is relative to the shape (0..1 fraction),
// alternate is a Cmd-Shift-click: open the other editor than source-click-target names
let onSourceClick: ((shapeId: string, clickY: number, alternate: boolean) => void) | null = null
export function setOnSourceClick(fn: ((shapeId: string, clickY: number, alternate: boolean) => void) | null) {
  onSourceClick = fn
}
export function getOnSourceClick() { return onSourceClick }
