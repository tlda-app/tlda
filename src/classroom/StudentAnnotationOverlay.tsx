import { useMemo } from 'react'
import { useSync } from '@tldraw/sync'
import { STORE_WS } from '../activeConfig'
import { appendToken } from '../authToken'
import { createDocumentShapeUtils, DOCUMENT_TOOLS } from '../SvgDocument'
import { INLINE_ASSETS } from '../inlineAssets'
import { studentOverlayRoomId } from './studentOverlayRoom'
import { AnnotationLayerCanvas as SharedAnnotationLayerCanvas, type AnnotationLayerCanvasProps as SharedProps } from './AnnotationLayerCanvas'

export type AnnotationLayerCanvasProps = Omit<SharedProps, 'shapeUtils' | 'tools'>
type StudentAnnotationOverlayProps = Omit<AnnotationLayerCanvasProps, 'store'> & {
  bookRoomId: string
  studentId: string
  roomId?: string
}

/** The writing viewer supplies its existing shape/tool composition. */
export function AnnotationLayerCanvas(props: AnnotationLayerCanvasProps) {
  const shapeUtils = useMemo(() => createDocumentShapeUtils(), [])
  return <SharedAnnotationLayerCanvas {...props} shapeUtils={shapeUtils} tools={DOCUMENT_TOOLS} />
}

/** Same stored student room, transport and annotation canvas as before. */
export function StudentAnnotationOverlay({ bookRoomId, studentId, roomId: explicitRoomId, ...canvas }: StudentAnnotationOverlayProps) {
  const roomId = explicitRoomId ?? studentOverlayRoomId(bookRoomId, studentId)
  const shapeUtils = useMemo(() => createDocumentShapeUtils(), [])
  const syncUri = useMemo(() => () => appendToken(`${STORE_WS}/sync/${roomId}`), [roomId])
  const store = useSync({ uri: syncUri, shapeUtils, assets: INLINE_ASSETS })
  return <SharedAnnotationLayerCanvas {...canvas} store={store} shapeUtils={shapeUtils} tools={DOCUMENT_TOOLS} />
}
