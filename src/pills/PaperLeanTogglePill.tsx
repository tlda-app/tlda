import { useSyncExternalStore } from 'react'
import {
  getPaperLeanReturn,
  hasActivePaperLean,
  isPaperLeanVisible,
  returnPaperLeanBack,
  subscribePaperLeanVisibility,
  togglePaperLeanVisible,
} from '../paperLeanVisibility'
import './PaperLeanTogglePill.css'

/**
 * Quiet toggle in the paper chrome to show or hide the Paper ⇄ Lean column
 * locally for this viewer, plus a one-click return pill after following an
 * in-column "Uses" jump. Renders nothing on documents without a Lean column.
 */
export function PaperLeanTogglePill({ projectName }: { projectName: string }) {
  const hasColumn = useSyncExternalStore(
    subscribePaperLeanVisibility,
    () => hasActivePaperLean(projectName),
  )
  const visible = useSyncExternalStore(
    subscribePaperLeanVisibility,
    () => isPaperLeanVisible(projectName),
  )
  const returnTarget = useSyncExternalStore(
    subscribePaperLeanVisibility,
    () => getPaperLeanReturn(projectName),
  )
  if (!hasColumn) return null
  return (
    <span className="paper-lean-pill-group">
      <button
        type="button"
        className={`paper-lean-toggle${visible ? '' : ' hidden'}`}
        aria-pressed={visible}
        data-testid="paper-lean-toggle"
        title={visible ? 'Hide Paper ⇄ Lean column (local to your view)' : 'Show Paper ⇄ Lean column'}
        onPointerDown={e => e.stopPropagation()}
        onClick={() => togglePaperLeanVisible(projectName)}
      >
        <span className="paper-lean-toggle-dot" aria-hidden="true" />
        <span>Paper ⇄ Lean</span>
      </button>
      {visible && returnTarget && (
        <button
          type="button"
          className="paper-lean-toggle paper-lean-return"
          data-testid="paper-lean-return"
          title={`Return to ${returnTarget.label}`}
          onPointerDown={e => e.stopPropagation()}
          onClick={() => returnPaperLeanBack(projectName)}
        >
          ← {returnTarget.label}
        </button>
      )}
    </span>
  )
}
