import type { ReactNode } from 'react'
import type { Editor } from 'tldraw'

export interface DocumentControlState {
  editor: Editor | null
  defaultPlaybackPlacement: 'above' | 'here'
}

/** Application content rendered under the editor's existing providers. */
export interface DocumentControls {
  canvas: ReactNode
  beforePanels?: (state: DocumentControlState) => ReactNode
  pills: (state: DocumentControlState) => ReactNode
  afterPills: (state: DocumentControlState) => ReactNode
  editorClassName?: string
}
