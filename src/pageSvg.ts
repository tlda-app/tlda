// The page's own SVG inside a paper page shape. The shape also holds chrome
// with its own icons (the document download button, 24×24 and textless),
// which comes first in the DOM: `querySelector('svg')` finds the icon.
export const PAGE_SVG = '.svg-page-content svg'
