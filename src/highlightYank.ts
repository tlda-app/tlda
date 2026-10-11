/**
 * The black highlighter yanks.
 *
 * Black is Skip's "cut" color (find-and-cards spec, 2026-10-10: "black
 * highlighter ... I use to signal 'cut' ... that could yank. no paste at
 * cursor; yank into register"). A black stroke over a rendered page takes the
 * source lines behind it -- the Quarto/Markdown he wrote, not the rendered
 * text -- into the editor's yank register and the clipboard, and he pastes
 * with `p` (or Cmd-V) where he wants it. It works on any rendered page on the canvas, including a card's
 * document and a past version, because the page's URL says which project and
 * version it is.
 *
 * The lines it took become the stroke's source lines, so hovering the stroke
 * shows exactly what is in the register.
 */
import type { Editor, TLShapeId } from 'tldraw'
import { Vim } from '@replit/codemirror-vim'
import { htmlSourceLineRangeInCanvasY } from './htmlSourceAnchors'
import { blockEnd } from './sourceBlocks'
import { log } from './logger'

export const YANK_HIGHLIGHT_COLOR = 'black'

/** Which project, and which past build if any, a rendered page's URL serves. */
export function renderedPageRef(url: string): { project: string; version: string | null } | null {
  const match = String(url || '').match(/\/docs\/([^/?#]+)\/(?:history\/shadow-([0-9a-f]{7,40})\/quarto\/)?/i)
  if (!match) return null
  return { project: decodeURIComponent(match[1]), version: match[2] || null }
}

async function readSource(project: string, version: string | null, file: string): Promise<string> {
  const res = version
    ? await fetch(`/api/projects/${encodeURIComponent(project)}/history/shadow/source?version=${encodeURIComponent(version)}&file=${encodeURIComponent(file)}`)
    : await fetch(`/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(file)}`)
  if (!res.ok) throw new Error(`${project}${version ? `@${version}` : ''}:${file} answered HTTP ${res.status}`)
  if (version) return String((await res.json())?.content ?? '')
  return res.text()
}

/** The rendered page under most of the stroke. */
function pageUnder(editor: Editor, stroke: { minX: number; minY: number; maxX: number; maxY: number }) {
  let best: { shape: any; bounds: any; overlap: number } | null = null
  for (const shape of editor.getCurrentPageShapes()) {
    if ((shape.type as string) !== 'html-page' || !(shape.props as any)?.source) continue
    const b = editor.getShapePageBounds(shape.id)
    if (!b) continue
    const w = Math.min(b.maxX, stroke.maxX) - Math.max(b.minX, stroke.minX)
    const h = Math.min(b.maxY, stroke.maxY) - Math.max(b.minY, stroke.minY)
    if (w <= 0 || h <= 0) continue
    if (!best || w * h > best.overlap) best = { shape, bounds: b, overlap: w * h }
  }
  return best
}

export async function yankHighlightSource(editor: Editor, highlightId: TLShapeId): Promise<string | null> {
  const highlight = editor.getShape(highlightId)
  if (!highlight || (highlight.props as any)?.color !== YANK_HIGHLIGHT_COLOR) return null
  const stroke = editor.getShapePageBounds(highlightId)
  if (!stroke) return null
  const under = pageUnder(editor, stroke)
  if (!under) return null
  const ref = renderedPageRef(String(under.shape.props.url || ''))
  if (!ref) return null
  const range = htmlSourceLineRangeInCanvasY(under.shape, under.bounds, stroke.minY, stroke.maxY)
  if (!range) {
    log.warn('yank', 'black stroke over a page that has not drawn its source lines; nothing yanked', {
      page: under.shape.id, url: under.shape.props.url,
    })
    return null
  }
  let source: string
  try {
    source = await readSource(ref.project, ref.version, range.file)
  } catch (e) {
    log.error('yank', 'source read failed; nothing yanked', {
      project: ref.project, version: ref.version, file: range.file,
      error: e instanceof Error ? e.message : String(e),
    })
    return null
  }
  const all = source.split('\n')
  const end = blockEnd(all, range.lastBlockLine)
  const taken = all.slice(range.startLine - 1, end)
  while (taken.length && !taken[taken.length - 1].trim()) taken.pop()
  if (!taken.length) return null
  const text = taken.join('\n')
  Vim.getRegisterController().pushText(null, 'yank', text, true, false)
  // And the clipboard, for everyone not in vim mode (Skip: "most people
  // probably don't want to be using Vim"). Paste with Cmd-V anywhere.
  navigator.clipboard?.writeText(text).catch((e: unknown) => {
    log.warn('yank', 'clipboard refused the yank; it is in the vim register only', {
      error: e instanceof Error ? e.message : String(e),
    })
  })

  const current = editor.getShape(highlightId)
  if (current) {
    editor.updateShape({
      id: highlightId,
      type: current.type,
      meta: {
        ...current.meta,
        projectName: ref.project,
        sourceLines: taken.map((content, i) => ({
          anchored: true, file: range.file, line: range.startLine + i, content,
        })),
        yanked: { project: ref.project, version: ref.version, file: range.file, startLine: range.startLine, endLine: range.startLine + taken.length - 1 },
      },
    } as Parameters<Editor['updateShape']>[0])
  }
  log.info('yank', 'black stroke yanked source', {
    project: ref.project, version: ref.version, file: range.file,
    lines: `${range.startLine}-${range.startLine + taken.length - 1}`,
  })
  return text
}
