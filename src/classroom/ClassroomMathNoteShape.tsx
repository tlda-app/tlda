import { BaseBoxShapeUtil, type TLBaseShape } from 'tldraw'
import MarkdownIt from 'markdown-it'
import { mathNoteProps } from '../../shared/shapes/math-note-schema.mjs'
import { renderMarkdownMathWith } from '../renderMarkdownMath'
import { HtmlSnapshotBody } from '../shapes/HtmlSnapshotBody'
import { katexStyles } from './captureKatexStyles'

// The existing Markdown/KaTeX renderer, without source editing, voice or fleet.
const markdown = new MarkdownIt({ html: true, breaks: true, linkify: true })
markdown.renderer.rules.link_open = (tokens, index, options, _environment, renderer) => {
  tokens[index].attrSet('target', '_blank'); tokens[index].attrSet('rel', 'noopener')
  return renderer.renderToken(tokens, index, options)
}

/** Retained annotation text is still rendered in old recordings and layers. */
type ClassroomMathNote = TLBaseShape<'math-note', { w: number; h: number; text: string; color: string }>
// The shared custom schema is outside tldraw's default TLShape union.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class ClassroomMathNoteShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'math-note' as const
  static override props = mathNoteProps
  getDefaultProps() { return { w: 450, h: 200, text: '', color: 'yellow' } }
  override canEdit = () => false
  component(shape: ClassroomMathNote) {
    // Stored note HTML stays in the same inert frame as carried answer copies.
    const html = `<!doctype html><html><head><style>${katexStyles()}</style><style>body{margin:8px;font:16px system-ui}img{max-width:100%}</style></head><body>${renderMarkdownMathWith(shape.props.text, true, markdown)}</body></html>`
    return <HtmlSnapshotBody shape={{ id: shape.id, type: 'html-snapshot', props: { w: shape.props.w, h: shape.props.h,
      cssW: shape.props.w, cssH: shape.props.h, html, label: 'Annotation' } }} />
  }
  getIndicatorPath(shape: ClassroomMathNote) { const path = new Path2D(); path.rect(0, 0, shape.props.w, shape.props.h); return path }
  indicator(shape: ClassroomMathNote) { return <rect width={shape.props.w} height={shape.props.h} /> }
}
