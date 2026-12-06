import { useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { readingFraction, readingPage, type ReadingPage } from '../leanReading'
import { getPaperLeanSections, subscribePaperLeanVisibility } from '../paperLeanVisibility'
import { showNavigateToast } from './HtmlPageShape'
import { CitationGroup, CitationLink } from '../classroom/paperLeanCitation'
import { fetchCrefNames } from '../docInfoCache'
import { CHECK_BADGE, collapsePaperLeanLinks, jumpToPaperLeanEntry, paperLeanSection } from '../paperLeanJump'

export function LeanReadingLinks({ project, shapeId, svgText, columnVersion, width, height, editor, content }: {
  project: string; shapeId: TLShapeId; svgText: string; columnVersion?: string; width: number; height: number; editor: Editor
  content: RefObject<HTMLDivElement | null>
}) {
  const page = useMemo(() => columnVersion ? null : readingPage(project, svgText), [project, svgText, columnVersion])
  const sections = useSyncExternalStore(subscribePaperLeanVisibility, () => getPaperLeanSections(editor))
  const [layout, setLayout] = useState<{ page: ReadingPage; points: ({ x: number; y: number } | null)[] } | null>(null)
  // What \Cref prints for each label, from the current build's theorem map.
  const [named, setNamed] = useState<{ page: ReadingPage; names: Record<string, string> } | null>(null)
  useEffect(() => {
    if (!page || !sections.length) return
    let active = true
    void fetchCrefNames(page.project, page.target).then(names => { if (active) setNamed({ page, names }) })
    return () => { active = false }
  }, [page, sections])
  const names = named && named.page === page ? named.names : {}
  useEffect(() => {
    if (!page || !sections.length) return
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
  }, [page, sections, content, width, height])

  if (!page || layout?.page !== page || !sections.length) return null
  const items = collapsePaperLeanLinks(page.entries, layout.points)
    .filter(item => paperLeanSection(sections, page.target, item.label))
  return <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
    {items.map(item => {
      const badge = item.checkStatus ? CHECK_BADGE[item.checkStatus] : null
      const labelText = [names[item.label], badge].filter(Boolean).join(' ') || null
      return <div key={item.label} onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()}>
        <CitationGroup left={item.point.x} top={item.point.y - 10} viewportWidth={Infinity}>
          <CitationLink entry={item.entry} name={labelText} refusal={null} tabbable
            onOpen={() => {
              void jumpToPaperLeanEntry(editor, {
                target: page.target,
                label: item.label,
                paperShapeId: shapeId,
                paperOffsetY: item.point.y,
                onError: message => showNavigateToast(editor, shapeId, message),
              })
            }} />
        </CitationGroup>
      </div>
    })}
  </div>
}
