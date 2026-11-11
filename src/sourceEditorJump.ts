/**
 * Where Cmd-click on a rendered passage opens its source: the browser source
 * editor or the local editor (texsync, e.g. Zed), by the person's
 * `source-click-target` preference. Cmd-Shift-click picks the other one.
 */
import { openInEditor } from './texsync'

export type SourceJump = { file: string; line: number; column?: number }

type BrowserEditor = {
  projectName: () => string | null
  onScreen: () => boolean
  jump: (target: SourceJump) => void
}

const editors = new Set<BrowserEditor>()

/** A mounted browser source editor offers itself as a Cmd-click target. */
export function registerBrowserSourceEditor(entry: BrowserEditor) {
  editors.add(entry)
  return () => { editors.delete(entry) }
}

function browserEditorFor(projectName: string, requireOnScreen: boolean) {
  const candidates = [...editors].filter(e => e.projectName() === projectName)
  return candidates.find(e => e.onScreen()) || (requireOnScreen ? null : candidates[0] || null)
}

export async function openSource(projectName: string, file: string, line: number, column?: number, alternate = false) {
  // With no browser editor open for the project, the local editor is the only one.
  if (!browserEditorFor(projectName, false)) {
    void openInEditor(projectName, file, line, column)
    return
  }
  // Loaded at click time: the page's click handler stays free of the
  // preference store's start-up (its logger and server sync).
  const { getPref } = await import('./preferences')
  const pref = getPref('source-click-target')
  const browser = pref === 'local' ? alternate : !alternate
  const target = browser ? browserEditorFor(projectName, pref === 'browser-visible') : null
  if (target) {
    target.jump({ file, line, column })
    return
  }
  // No browser editor to take it (or the local one was asked for).
  void openInEditor(projectName, file, line, column)
}
