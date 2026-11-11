import type { ReactNode } from 'react'
import type { Editor, TLShape } from 'tldraw'
import { useValue } from 'tldraw'
import { maximizeFleetPanel, maximizedFleetPanel, restoreFleetPanel, lockMaximizedFleetSize } from './fleet-maximize'
import { selectFleetShapeForLayout } from './fleet-utils'

type FleetPanelButtonGroupProps = {
  editor: Editor
  shape: TLShape
  children?: ReactNode
  className?: string
  basePosition?: 'first' | 'last'
}

function stopPanelEvent(e: { stopPropagation: () => void }) {
  e.stopPropagation()
}

function FleetPanelBaseButtons({ editor, shape }: { editor: Editor; shape: TLShape }) {
  const maximized = useValue('panel maximized', () => maximizedFleetPanel.get()?.id === shape.id, [shape.id])
  return (
    <>
      <button
        className="fleet-close-btn"
        onPointerUp={(e) => {
          stopPanelEvent(e)
          editor.deleteShapes([shape.id])
        }}
        title="Close"
      >
        ×
      </button>
      <button className="fleet-maximize-btn" title={maximized ? 'Restore' : 'Maximize'}
        aria-label={maximized ? 'Restore' : 'Maximize'}
        onPointerUp={e => { stopPanelEvent(e); if (maximized) restoreFleetPanel(); else maximizeFleetPanel(editor, shape) }}>
        {maximized ? '↙' : '↗'}
      </button>
      {maximized && <button className="fleet-lock-size-btn" title="Lock size for all maximized shapes"
        aria-label="Lock size for all maximized shapes"
        onPointerUp={e => { stopPanelEvent(e); lockMaximizedFleetSize() }}>▣</button>}
      <button
        className="fleet-layout-btn"
        onPointerUp={(e) => {
          stopPanelEvent(e)
          selectFleetShapeForLayout(editor, shape)
        }}
        title="Resize / move"
      >
        ⊞
      </button>
    </>
  )
}

export function FleetPanelButtonGroup({
  editor,
  shape,
  children,
  className = '',
  basePosition = 'first',
}: FleetPanelButtonGroupProps) {
  const base = <FleetPanelBaseButtons editor={editor} shape={shape} />
  return (
    <div
      className={`fleet-btn-group${className ? ` ${className}` : ''}`}
      onPointerDown={stopPanelEvent}
    >
      {basePosition === 'first' && base}
      {children}
      {basePosition === 'last' && base}
    </div>
  )
}
