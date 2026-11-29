import { useCallback, useEffect, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { watchDiffPages, type DiffPagePrompt, type DiffPageResult, type PageProof } from '../historyPageProof'
import { PDF_HEIGHT } from '../layoutConstants'
import { diffHtmlPages } from '../htmlCompare'

/** A changed run the page could not verify (a macro, citation or math); it is listed, never drawn. */
export interface UnverifiedChange { pane: 'current' | 'historical'; file: string; line: number; pages: number[]; text: string; reason: string }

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
  const [pagePrompt, setPagePrompt] = useState<DiffPagePrompt | null>(null)
  const [unverified, setUnverified] = useState<UnverifiedChange[]>([])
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
      setPagePrompt(null)
      setUnverified([])
      return
    }

    let cancelled = false
    const controller = new AbortController()
    const unsubscribe: (() => void)[] = []
    clear()
    setPagePrompt(null)
    setUnverified([])
    setLoading(true)
    setError(null)
    const triggerId = `whole-doc:${activeHash}`

    void (async () => {
      const collected: any[] = []
      const results: DiffPageResult[] = []
      const unverifiedByKey = new Map<string, UnverifiedChange>()
      const editorNow = editorRef.current
      const currentOccurrence = { commitHash, sourceRevision, acceptSeq, buildReadyAt }
      function checkOccurrence() {
        const now = displayedPublication(editorRef.current)
        if (editorNow !== editorRef.current || now?.commitHash !== commitHash || now?.sourceRevision !== sourceRevision ||
            now?.acceptSeq !== acceptSeq || now?.buildReadyAt !== buildReadyAt) {
          throw new Error('Displayed publication changed during comparison')
        }
      }
      try {
        // An HTML document: each current page against its old render beside
        // it, every word. The pages are already loaded; nothing goes to the
        // server. Waits (bounded) for the old renders to finish loading.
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
          if (cancelled) return
          checkOccurrence()
          const response = await fetch(`/api/projects/${projectName}/history/diff-region`, {
            method: 'POST', signal: controller.signal,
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
          const body = await response.json() as { shapes?: unknown; pageProofs?: PageProof[]; unverified?: UnverifiedChange[] }
          // A missing shapes array is a malformed reply, never an empty page.
          if (!Array.isArray(body.shapes)) {
            throw new Error(`whole-document diff failed on page ${page}: malformed response (missing shapes)`)
          }
          if (!Array.isArray(body.pageProofs)) throw new Error('Missing TeX page verification in diff response')
          // A source line crossing a page break is reported by both pages.
          for (const change of body.unverified ?? []) {
            unverifiedByKey.set(JSON.stringify([change.pane, change.file, change.line, change.text]), change)
          }
          if (body.shapes.length || body.pageProofs.length) {
            results.push({ page, proofs: body.pageProofs, shapes: body.shapes as DiffPageResult['shapes'] })
          }
        }
        if (cancelled) return
        setUnverified([...unverifiedByKey.values()])
        if (!editorNow) throw new Error('Editor unavailable at publish time')
        if (htmlCurrent.length) {
          if (collected.length) editorNow.createShapes(collected)
          shapeIdsRef.current = new Set(collected.map(s => s.id))
          return
        }
        unsubscribe.push(watchDiffPages(editorNow, pages, activeHash, results, checkOccurrence, (shapes, pending) => {
          const ids = new Set(shapes.map(s => s.id))
          const remove = [...shapeIdsRef.current].filter(id => !ids.has(id))
          const add = shapes.filter(s => !shapeIdsRef.current.has(s.id))
          if (remove.length) editorNow.deleteShapes(remove)
          if (add.length) editorNow.createShapes(add)
          shapeIdsRef.current = ids
          setPagePrompt(pending)
        }, error => {
          clear()
          setPagePrompt(null)
          setError(error instanceof Error ? error.message : String(error))
        }))
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : String(error))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      for (const stop of unsubscribe) stop()
      clear()
    }
  }, [visible, activeHash, commitHash, sourceRevision, acceptSeq, buildReadyAt, pages, pageCount, columnX, shadowYOffset, projectName, editorRef, clear])

  const toggle = useCallback(() => setVisible(value => !value), [])
  return { wholeDocumentDiffVisible: visible, wholeDocumentDiffLoading: loading, wholeDocumentDiffError: error, wholeDocumentDiffPending: pagePrompt, wholeDocumentDiffUnverified: unverified, toggleWholeDocumentDiff: toggle }
}
