import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import { insertPreviewEyes, bindPreviewEyes } from '../previewEye'
import { paperLink, pinnedSourceUrl, readingFraction, readingPage, type ReadingPage } from '../leanReading'
import { dispatchManagedAnnotationViewerHide, dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { createReadingCard } from './InlineDocShape'
import { getHtmlHeadingY } from './HtmlPageShape'
import { CitationGroup, CitationLink } from '../classroom/paperLeanCitation'
import { fetchCrefNames } from '../docInfoCache'
import { CHECK_BADGE, collapsePaperLeanLinks, hasPaperLeanColumn, jumpToPaperLeanEntry } from '../paperLeanJump'

export function LeanReadingLinks({ project, shapeId, svgText, columnVersion, width, height, editor, content }: {
  project: string; shapeId: TLShapeId; svgText: string; columnVersion?: string; width: number; height: number; editor: Editor
  content: RefObject<HTMLDivElement | null>
}) {
  const page = useMemo(() => readingPage(project, svgText, columnVersion), [project, svgText, columnVersion])
  const overlay = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<{ page: ReadingPage; points: ({ x: number; y: number } | null)[] } | null>(null)
  const useReadableColumn = useValue('has paper-lean column', () => !columnVersion && hasPaperLeanColumn(editor), [editor, columnVersion])
  // What \Cref prints for each label, from the current build's theorem map. A
  // comparison column shows another build, whose names that map does not give.
  const [named, setNamed] = useState<{ page: ReadingPage; names: Record<string, string> } | null>(null)
  useEffect(() => {
    if (!page || columnVersion) return
    let active = true
    void fetchCrefNames(page.project, page.target).then(names => { if (active) setNamed({ page, names }) })
    return () => { active = false }
  }, [page, columnVersion])
  const names = named && named.page === page && !columnVersion ? named.names : {}
  useEffect(() => {
    if (!page) return
    // The parent injects the SVG after commit. Measure only this linked page,
    // once its own text is present and its font metrics are available.
    let active = true
    const frame = requestAnimationFrame(() => { void document.fonts.ready.then(() => {
      const svg = content.current?.querySelector('svg')
      if (!active || !svg) return
      const bounds = svg.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return
      const rows = Array.from(svg.querySelectorAll('text')).map(t => t.getBoundingClientRect())
      setLayout({ page, points: page.entries.map(entry => {
        const fraction = readingFraction(svg, entry)
        if (fraction === null) return null
        const y = bounds.top + fraction * bounds.height
        const line = rows.filter(r => r.top <= y + 2 && r.bottom >= y - 2)
        const x = line.length ? (Math.max(...line.map(r => r.right)) - bounds.left) * width / bounds.width : width
        return { x: x + 4, y: fraction * height }
      }) })
    }) })
    return () => { active = false; cancelAnimationFrame(frame) }
  }, [page, content, width, height])

  useEffect(() => {
    const root = overlay.current
    // When the readable Paper ⇄ Lean column is beside the paper, positions in
    // the text link directly into that column instead of spawning hover cards.
    if (!root || !page || layout?.page !== page || useReadableColumn) return
    insertPreviewEyes(root, '[data-block]')
    let showing = false
    const close = () => { if (showing) { showing = false; dispatchManagedAnnotationViewerHide() } }
    const unbind = bindPreviewEyes(root, '[data-block]', {
      open(a, eye) {
        close()
        const entry = page.entries[Number(a.dataset.block)]
        if (!entry) return
        const link = paperLink(page, entry, shapeId)
        const point = layout.points[Number(a.dataset.block)]
        if (!point) return
        showing = true
        const url = pinnedSourceUrl(link)
        dispatchManagedAnnotationViewerRequest({
          surfaceKey: shapeId + ':lean:' + link.input + ':' + entry.path + ':' + entry.startLine,
          bounds: { x: 0, y: 0, w: 650, h: 450 }, shapeIds: [], label: entry.part || entry.label,
          chipRect: eye.getBoundingClientRect(), source: url,
          owner: isDeviceReady() ? { userId: getHumanId(), deviceId: getDeviceId() } : { userId: '', deviceId: '' },
          viewport: { w: window.innerWidth, h: window.innerHeight },
          frame: { mode: 'section', path: url, href: url, at: null, place: { kind: 'line', line: entry.startLine },
            reading: { link, paperOffsetY: point.y } },
        })
      },
      close(_a, _eye, related) { if (related?.closest('.annotation-viewer')) return false; close() },
    })
    return () => { unbind(); close() }
  }, [page, layout, shapeId, useReadableColumn])
  if (!page || layout?.page !== page) return null
  if (useReadableColumn) {
    const items = collapsePaperLeanLinks(page.entries, layout.points)
    return <div ref={overlay} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {items.map(item => {
        const displayName = names[item.label] || null
        const badge = item.checkStatus ? CHECK_BADGE[item.checkStatus] : null
        const labelText = [displayName, badge].filter(Boolean).join(' ') || null
        return <div key={item.label} onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()}>
          <CitationGroup left={item.point.x} top={item.point.y - 10} viewportWidth={Infinity}>
            <CitationLink entry={item.entry} name={labelText} refusal={null} tabbable
              onOpen={() => {
                const jumped = jumpToPaperLeanEntry(editor, {
                  target: page.target,
                  page: page.page,
                  label: item.label,
                  paperShapeId: shapeId,
                  paperOffsetY: item.point.y,
                  getHeadingY: getHtmlHeadingY,
                })
                if (!jumped) {
                  editor.markHistoryStoppingPoint()
                  editor.select(createReadingCard(editor, paperLink(page, item.entry, shapeId), item.point.y))
                }
              }} />
          </CitationGroup>
        </div>
      })}
    </div>
  }
  const rows = new Map<number, { x: number; blocks: number[] }>()
  layout.points.forEach((point, index) => {
    if (!point) return
    const row = rows.get(point.y) ?? { x: point.x, blocks: [] }
    row.blocks.push(index)
    rows.set(point.y, row)
  })
  return <div ref={overlay} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
    {[...rows].map(([y, row]) => <div key={y} onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()}>
      <CitationGroup left={row.x} top={y - 10} viewportWidth={Infinity}>{row.blocks.map(i => {
        const entry = page.entries[i]
        const link = paperLink(page, entry, shapeId)
        return <CitationLink key={entry.path + ':' + entry.startLine} entry={entry} name={names[entry.label] || null} refusal={null} tabbable block={i}
          onOpen={() => {
            editor.markHistoryStoppingPoint()
            editor.select(createReadingCard(editor, link, y))
          }} />
      })}</CitationGroup>
    </div>)}
  </div>
}
