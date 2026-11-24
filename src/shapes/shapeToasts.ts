import { atom, useSvgExportContext, useToasts as useTldrawToasts, type TLUiToastsContextType } from 'tldraw'

// An export draws a still image, so a toast raised in one is dropped.
const NO_TOASTS: TLUiToastsContextType = {
  addToast: toast => toast.id ?? '',
  removeToast: id => id,
  clearToasts: () => {},
  toasts: atom('no toasts', []),
}

/**
 * tldraw's toasts for a shape component, and a no-op inside an image export.
 *
 * A shape's component() does not only render on the canvas. tldraw exports a
 * shape that has no toSvg (an agent's screenshot, an image or SVG export) by
 * rendering component() into a React root of its own, which carries none of
 * <Tldraw>'s UI providers; tldraw's useToasts throws there, and the app's shape
 * boundary turns the throw into the app's error screen. That root draws a still
 * image nobody can click, so it has no toast to show.
 *
 * Only the export root is excused. Anywhere else a missing provider is a real
 * defect, so it still throws.
 */
export function useToasts(): TLUiToastsContextType {
  const exporting = useSvgExportContext() !== null
  try {
    return useTldrawToasts()
  } catch (error) {
    if (exporting) return NO_TOASTS
    throw error
  }
}
