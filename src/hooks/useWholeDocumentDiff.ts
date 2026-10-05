import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { PDF_HEIGHT } from '../layoutConstants'

export function useWholeDocumentDiff(
  editorRef: React.MutableRefObject<Editor | null>,
  projectName: string,
  activeHash: string | null,
  pageCount: number,
  columnX: number,
  shadowYOffset: number,
) {
  const [visible, setVisible] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shapeIdsRef = useRef<Set<TLShapeId>>(new Set())

  const clear = useCallback(() => {
    const editor = editorRef.current
    const ids = [...shapeIdsRef.current].filter(id => editor?.getShape(id))
    shapeIdsRef.current.clear()
    if (editor && ids.length > 0) editor.deleteShapes(ids)
  }, [editorRef])

  useEffect(() => {
    if (!visible || !activeHash || !columnX || pageCount < 1) {
      clear()
      setLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    clear()
    setLoading(true)
    setError(null)
    const triggerId = `whole-doc:${activeHash}`

    void (async () => {
      const collected: any[] = []
      try {
        for (let page = 1; page <= pageCount; page += 1) {
          const response = await fetch(`/api/projects/${projectName}/history/diff-region`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              hash7: activeHash.slice(0, 7),
              page,
              pdfYMin: 0,
              pdfYMax: PDF_HEIGHT,
              columnX,
              shadowYOffset,
              triggerId,
              publish: false,
            }),
          })
          if (!response.ok) throw new Error(`whole-document diff failed on page ${page}: ${response.status}`)
          const body = await response.json() as { shapes?: unknown }
          // A missing shapes array is a malformed reply, never an empty page.
          if (!Array.isArray(body.shapes)) {
            throw new Error(`whole-document diff failed on page ${page}: malformed response (missing shapes)`)
          }
          collected.push(...body.shapes)
        }
        // The server wrote nothing for this run, so a cancelled run has
        // nothing to clean up — and publishes nothing. Only a complete,
        // successful, uncancelled run reaches the publish below.
        if (cancelled) return
        const editor = editorRef.current
        if (!editor) {
          throw new Error('whole-document diff failed: editor unavailable at publish time')
        }
        if (collected.length > 0) {
          editor.createShapes(collected as Parameters<Editor['createShapes']>[0])
        }
        shapeIdsRef.current = new Set(collected.map(s => (s as { id: TLShapeId }).id))
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : String(error))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      clear()
    }
  }, [visible, activeHash, pageCount, columnX, shadowYOffset, projectName, editorRef, clear])

  const toggle = useCallback(() => setVisible(value => !value), [])
  return { wholeDocumentDiffVisible: visible, wholeDocumentDiffLoading: loading, wholeDocumentDiffError: error, toggleWholeDocumentDiff: toggle }
}
