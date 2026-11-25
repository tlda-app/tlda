import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { insertPreviewEyes, bindPreviewEyes } from '../previewEye'
import { paperLink, pinnedSourceUrl, readCompanion, readingFraction, readingPage, type ReadingPage } from '../leanReading'
import { requestReading } from '../leanReadingRequest'
import { dispatchManagedAnnotationViewerHide, dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { createDocCard } from './InlineDocShape'

const escape = (v: string) => v.replace(/[&<>]/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;'}[c]!))

export function LeanReadingLinks({ project, shapeId, svgText, columnVersion, width, height, editor, content }: {
  project: string; shapeId: TLShapeId; svgText: string; columnVersion?: string; width: number; height: number; editor: Editor
  content: RefObject<HTMLDivElement | null>
}) {
  const page = useMemo(() => readingPage(project, svgText, columnVersion), [project, svgText, columnVersion])
  const overlay = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<{ page: ReadingPage; points: ({ x: number; y: number } | null)[] } | null>(null)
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
    if (!root || !page || layout?.page !== page) return
    insertPreviewEyes(root, 'a[data-block]')
    let pending: AbortController | undefined
    const close = () => { if (pending) { pending.abort(); pending = undefined; dispatchManagedAnnotationViewerHide() } }
    const unbind = bindPreviewEyes(root, 'a[data-block]', {
      open(a, eye) {
        close()
        const entry = page.entries[Number(a.dataset.block)]
        if (!entry) return
        const link = paperLink(page, entry, shapeId)
        const controller = new AbortController()
        pending = controller
        const show = (text: string) => {
          if (controller.signal.aborted) return
          const url = pinnedSourceUrl(link)
          dispatchManagedAnnotationViewerRequest({
            surfaceKey: shapeId + ':lean:' + link.input + ':' + entry.path + ':' + entry.startLine,
            bounds: { x: 0, y: 0, w: 650, h: 450 }, shapeIds: [], label: entry.part || entry.label,
            chipRect: eye.getBoundingClientRect(), source: url,
            owner: isDeviceReady() ? { userId: getHumanId(), deviceId: getDeviceId() } : { userId: '', deviceId: '' },
            viewport: { w: window.innerWidth, h: window.innerHeight },
            frame: { mode: 'section', path: url, href: url, at: null, place: { kind: 'line', line: entry.startLine },
              srcDoc: '<!doctype html><meta charset="utf-8"><pre style="white-space:pre-wrap">' + escape(text) + '</pre>' },
          })
        }
        show('Opening file…')
        void readCompanion(link, requestReading, controller.signal).then(result => show(result.block.text), error => show(error.message))
      },
      close(_a, _eye, related) { if (related?.closest('.annotation-viewer')) return false; close() },
    })
    return () => { unbind(); close() }
  }, [page, layout, shapeId])
  if (!page || layout?.page !== page) return null
  const rows = new Map<number, { x: number; blocks: number[] }>()
  layout.points.forEach((point, index) => {
    if (!point) return
    const row = rows.get(point.y) ?? { x: point.x, blocks: [] }
    row.blocks.push(index)
    rows.set(point.y, row)
  })
  return <div ref={overlay} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
    {[...rows].map(([y, row]) => <span key={y} style={{ position: 'absolute', left: row.x, top: y, transform: 'translateY(-80%)', fontSize: 11, whiteSpace: 'nowrap', pointerEvents: 'all' }}
      onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()}>
      {row.blocks.map(i => {
        const entry = page.entries[i]
        const sectionRoute = entry.passageLine !== undefined && entry.passageLine !== entry.paperLine
        const link = paperLink(page, entry, shapeId)
        return <span key={entry.path + ':' + entry.startLine}>
          <a href={pinnedSourceUrl(link)} data-block={i} title={[entry.path, entry.part || entry.label, ...(sectionRoute ? [`Source line ${entry.passageLine} has no unique printed position`] : [])].join(' · ')} onClick={e => {
            e.preventDefault(); e.stopPropagation()
            const bounds = editor.getShapePageBounds(shapeId)
            if (!bounds) return
            const right = editor.getCurrentPageShapes().filter(s => String(s.type) === 'svg-page')
              .reduce((max, s) => Math.max(max, editor.getShapePageBounds(s)?.maxX ?? max), bounds.maxX)
            createDocCard(editor, { x: right + 16, y: bounds.y + y }, { url: pinnedSourceUrl(link),
              title: [entry.path.split('/').at(-1), entry.part || entry.label, page.revision.slice(0, 7)].join(' · '),
              line: entry.startLine, reading: link })
          }}>Lean{sectionRoute ? ` · section (source line ${entry.passageLine})` : entry.status === 'differs' ? ' · quote differs' : ''}</a>
        </span>
      })}
    </span>)}
  </div>
}
