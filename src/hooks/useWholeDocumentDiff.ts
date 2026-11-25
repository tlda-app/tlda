import { useCallback, useEffect, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { subscribeSvgText } from '../stores/svgTextStore'
import { verifyHistoryPage, type PageProof } from '../historyPageProof'
import { PDF_HEIGHT } from '../layoutConstants'
import { diffHtmlPages } from '../htmlCompare'

function displayedPublication(editor: Editor | null) {
  const shape = editor?.getShape('shape:doc-version--sentinel' as TLShapeId)
  return shape?.props as { commitHash?: string; sourceRevision?: string; acceptSeq?: number; buildReadyAt?: number } | undefined
}

export function useWholeDocumentDiff(
  editorRef: React.MutableRefObject<Editor | null>,
  projectName: string,
  activeHash: string | null,
  pages: readonly { shapeId: TLShapeId }[],
  columnX: number,
  shadowYOffset: number,
) {
  const pageCount = pages.length
  const occurrence = useValue('whole-diff-current-occurrence', () => displayedPublication(editorRef.current), [editorRef.current])
  const { commitHash, sourceRevision, acceptSeq, buildReadyAt } = occurrence ?? {}
  const [visible, setVisible] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shapeIdsRef = useRef<Set<TLShapeId>>(new Set())

  const clear = useCallback(() => {
    const editor = editorRef.current
    // Whole-document results from any earlier run, including one a closed tab
    // left behind: they sit on text that has since moved.
    const stale = editor
      ? editor.getCurrentPageShapes()
        .filter(s => String((s.meta as { diffTrigger?: unknown })?.diffTrigger || '').startsWith('whole-doc:'))
        .map(s => s.id)
      : []
    const ids = [...new Set([...shapeIdsRef.current, ...stale])].filter(id => editor?.getShape(id))
    shapeIdsRef.current.clear()
    if (editor && ids.length > 0) editor.deleteShapes(ids)
  }, [editorRef])

  useEffect(() => {
    if (!visible || !activeHash || !Number.isFinite(columnX) || pageCount < 1) {
      clear()
      setLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    const unsubscribe: (() => void)[] = []
    clear()
    setLoading(true)
    setError(null)
    const triggerId = `whole-doc:${activeHash}`

    void (async () => {
      const collected: any[] = []
      const checkedPages: Awaited<ReturnType<typeof verifyHistoryPage>>[] = []
      const currentOccurrence = { commitHash, sourceRevision, acceptSeq, buildReadyAt }
      try {
        // An HTML document: each current page against its old render beside
        // it, every word. The pages are already loaded; nothing goes to the
        // server. Waits (bounded) for the old renders to finish loading.
        const editorNow = editorRef.current
        const htmlCurrent = editorNow
          ? (editorNow.getCurrentPageShapes() as any[]).filter(s => s.type === 'html-page' && !String(s.id).includes('col-') && s.props?.source)
          : []
        if (editorNow && htmlCurrent.length > 0) {
          const hash7 = activeHash.slice(0, 7)
          const oldPattern = new RegExp(`^shape:col-\\d+-shadow-${hash7}-p(\\d+)$`)
          for (let attempt = 0; ; attempt += 1) {
            const olds = (editorNow.getCurrentPageShapes() as any[]).filter(s => s.type === 'html-page' && oldPattern.test(String(s.id)))
            const sorted = [...htmlCurrent].sort((a, b) => a.y - b.y || a.x - b.x)
            const pairs = sorted.map((current, i) => [current, olds.find(o => Number(oldPattern.exec(String(o.id))?.[1]) === i + 1)])
            try {
              if (pairs.some(([, old]) => !old)) throw new Error('the old version has not been placed yet')
              for (const [current, old] of pairs) collected.push(...diffHtmlPages(editorNow, current.id, old.id, triggerId, null))
              break
            } catch (e) {
              collected.length = 0
              if (cancelled) return
              if (attempt >= 30) throw new Error(`whole-document diff failed: ${e instanceof Error ? e.message : String(e)}`)
              await new Promise(resolve => setTimeout(resolve, 1000))
            }
          }
        } else for (let page = 1; page <= pageCount; page += 1) {
          const response = await fetch(`/api/projects/${projectName}/history/diff-region`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              hash7: activeHash.slice(0, 7),
              currentOccurrence,
              historicalRevision: activeHash,
              page,
              pdfYMin: 0,
              pdfYMax: PDF_HEIGHT,
              columnX,
              shadowYOffset,
              triggerId,
              publish: false,
            }),
          })
          if (!response.ok) {
            const problem = await response.json().catch(() => null)
            const reason = [problem?.error, problem?.detail].filter(Boolean).join(' — ')
            throw new Error(`Page ${page} (HTTP ${response.status})${reason ? ': ' + reason : ''}`)
          }
          const body = await response.json() as { shapes?: unknown; pageProofs?: PageProof[] }
          // A missing shapes array is a malformed reply, never an empty page.
          if (!Array.isArray(body.shapes)) {
            throw new Error(`whole-document diff failed on page ${page}: malformed response (missing shapes)`)
          }
          if (!Array.isArray(body.pageProofs)) throw new Error('Missing TeX page verification in diff response')
          for (const proof of body.pageProofs) {
            if (!editorNow) throw new Error('Cannot verify the displayed TeX page')
            checkedPages.push(await verifyHistoryPage(editorNow, proof, pages, activeHash))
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
        if (!htmlCurrent.length) {
          const now = displayedPublication(editor)
          if (now?.commitHash !== commitHash || now?.sourceRevision !== sourceRevision ||
              now?.acceptSeq !== acceptSeq || now?.buildReadyAt !== buildReadyAt) {
            throw new Error('Displayed publication changed during comparison')
          }
        }
        for (const page of checkedPages) page.check()
        if (collected.length > 0) {
          editor.createShapes(collected as Parameters<Editor['createShapes']>[0])
        }
        for (const page of checkedPages) {
          unsubscribe.push(subscribeSvgText(page.shapeId, () => {
            if (!cancelled) {
              clear()
              setError('Displayed SVG changed after comparison')
            }
          }))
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
      for (const stop of unsubscribe) stop()
      clear()
    }
  }, [visible, activeHash, commitHash, sourceRevision, acceptSeq, buildReadyAt, pages, pageCount, columnX, shadowYOffset, projectName, editorRef, clear])

  const toggle = useCallback(() => setVisible(value => !value), [])
  return { wholeDocumentDiffVisible: visible, wholeDocumentDiffLoading: loading, wholeDocumentDiffError: error, toggleWholeDocumentDiff: toggle }
}
