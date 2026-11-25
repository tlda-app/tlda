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
const launchers = new Map<string, (target: SourceJump) => void>()

/** A mounted browser source editor offers itself as a Cmd-click target. */
export function registerBrowserSourceEditor(entry: BrowserEditor) {
  editors.add(entry)
  return () => { editors.delete(entry) }
}

/**
 * A mounted workspace canvas offers to place a new browser source editor on
 * the HUD when Cmd-click wants the browser editor and none is open yet.
 */
export function registerSourceEditorLauncher(projectName: string, launch: (target: SourceJump) => void) {
  launchers.set(projectName, launch)
  return () => {
    if (launchers.get(projectName) === launch) launchers.delete(projectName)
  }
}

function browserEditorFor(projectName: string, requireOnScreen: boolean) {
  const candidates = [...editors].filter(e => e.projectName() === projectName)
  return candidates.find(e => e.onScreen()) || (requireOnScreen ? null : candidates[0] || null)
}

export async function openSource(projectName: string, file: string, line: number, column?: number, alternate = false) {
  // Loaded at click time: the page's click handler stays free of the
  // preference store's start-up (its logger and server sync).
  const { getPref } = await import('./preferences')
  const pref = getPref('source-click-target')
  const wantsBrowser = pref === 'local' ? alternate : !alternate
  if (wantsBrowser) {
    const requireOnScreen = pref === 'browser-visible' && !alternate
    const target = browserEditorFor(projectName, requireOnScreen)
    if (target) {
      target.jump({ file, line, column })
      return
    }
    // When 'browser' is chosen (or alternate-clicked from 'local') and no
    // browser editor is open yet, launch one for HUD placement instead of
    // silently falling back to a local texsync daemon the user may not run.
    if (!requireOnScreen) {
      const launch = launchers.get(projectName)
      if (launch) {
        launch({ file, line, column })
        return
      }
    }
  }
  // Local editor requested, or 'browser-visible' with no visible browser editor.
  void openInEditor(projectName, file, line, column)
}
