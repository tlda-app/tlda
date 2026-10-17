import type { ReactNode } from 'react'
import type { SvgDocument } from '../svgDocumentLoader'
import type { DocumentControlState } from '../documentControls'
import { DocumentCanvasControls } from '../DocumentCanvasControls'
import { ClassroomPlaybackPill } from '../pills/ClassroomPlaybackPill'
import { ClassroomDocViewPlayback } from '../overlays/ClassroomDocViewPlayback'
import { PrefSubsection } from '../panels/PrefsTab'

export function ClassroomDocumentControls({ document, panel }: { document: SvgDocument; panel: ReactNode }) {
  return <DocumentCanvasControls document={document} panel={panel} />
}

export function ClassroomDocumentPills({ editor, defaultPlaybackPlacement, routeScoped }: DocumentControlState & { routeScoped: boolean }) {
  return editor && <ClassroomPlaybackPill
    mainEditor={editor}
    defaultPlacement={routeScoped ? defaultPlaybackPlacement : undefined}
    routeScoped={routeScoped}
  />
}

export function ClassroomDocumentOverlays({ editor }: DocumentControlState) {
  // Classroom playback lives in a real fleet-docview shape, toggled from
  // the classroom pill in the build-pills row above. The fixed panel that
  // used to sit here is gone: it was its own chrome rather than a shape,
  // which is why it never looked like the dock it embedded.
  return editor && <ClassroomDocViewPlayback mainEditor={editor} />
}

export function ClassroomIdentitySettings() {
  return <PrefSubsection title="User">
    <div style={{ fontSize: 11 }}>Your identity is managed by this course.</div>
  </PrefSubsection>
}
