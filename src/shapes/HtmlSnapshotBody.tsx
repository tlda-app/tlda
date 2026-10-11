/**
 * The body of an HTML snapshot: its document in an iframe, laid out at the
 * size it was copied at and scaled to the shape. Separate from the shape util
 * so this file exports only a component.
 */

import { HTMLContainer } from 'tldraw'
import type { HtmlSnapshotShape } from './HtmlSnapshotShape'

export function HtmlSnapshotBody({ shape }: { shape: HtmlSnapshotShape }) {
  const { w, h, cssW, cssH, html, label } = shape.props
  const scale = cssW > 0 ? w / cssW : 1
  return (
    <HTMLContainer style={{ width: w, height: h, overflow: 'hidden', pointerEvents: 'none' }}>
      <iframe
        title={label || 'snapshot'}
        srcDoc={html}
        // Inert: a copy to read and mark over, not a page to run.
        sandbox=""
        style={{
          width: cssW,
          height: cssH,
          border: 0,
          background: 'transparent',
          transform: `scale(${scale})`,
          transformOrigin: '0 0',
          pointerEvents: 'none',
        }}
      />
    </HTMLContainer>
  )
}
