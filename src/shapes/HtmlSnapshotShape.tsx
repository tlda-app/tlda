/**
 * HtmlSnapshotShape — a piece of a rendered document, copied out whole.
 *
 * Its markup carries every stylesheet and image it uses (see
 * src/sticky/htmlSnapshot.ts), so it renders the same wherever it is and for
 * whoever reads it. A marking sticky's layer opens holding two of these, the
 * solution and the student's answer, and the ink is written over them.
 */

import { BaseBoxShapeUtil, type SvgExportContext } from 'tldraw'
import { embedSvgHtml } from '@tldraw/editor'
import { htmlSnapshotProps } from '../../shared/shapes/html-snapshot-schema.mjs'
import { HtmlSnapshotBody } from './HtmlSnapshotBody'
import { htmlForPdf } from '../sticky/pdfAssets'
import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { cachedEmbed } from '../sticky/exportEmbedCache'
import { EMBED_BASE_MS, embedBudgetMs, embedFailure } from '../sticky/embedBudget'

export type HtmlSnapshotShape = {
  id: string
  type: 'html-snapshot'
  props: { w: number; h: number; cssW: number; cssH: number; html: string; label: string }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class HtmlSnapshotShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'html-snapshot' as const
  static override props = htmlSnapshotProps

  getDefaultProps() {
    return { w: 400, h: 300, cssW: 400, cssH: 300, html: '', label: '' }
  }

  // A copy of what was there: read and written over, not edited or resized.
  override canEdit = () => false
  override canResize = () => false
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: HtmlSnapshotShape) {
    return <HtmlSnapshotBody shape={shape} />
  }

  /**
   * The embedded copy of this snapshot, made once per marked-PDF export: every tile of a tall
   * page asks for the same copy and each takes its own clone (see exportEmbedCache).
   */
  private embedded(shape: HtmlSnapshotShape, options: { strict?: boolean; signal?: AbortSignal }) {
    const { cssW, cssH, html } = shape.props
    return cachedEmbed<HTMLElement>(this.editor, html, `${options.strict}|${cssW}|${cssH}`, async (): Promise<HTMLElement> => {
      const admitted = await htmlForPdf(html, true)
      // Use the same isolated document and viewport as native playback. The
      // standard embedder samples :root, media queries and inherited styles
      // before this disposable copy is adopted into the host SVG document.
      const tools = snapshotResources(window, () => { throw new Error('SVG export requires already carried resource bytes.') })
      const measured = { elements: 0, budgetMs: EMBED_BASE_MS }
      const started = performance.now()
      try {
        return await tools.withDocument(document, admitted, { cssW, cssH, signal: options.signal }, async (source, _frame, restartDeadline) => {
          // The embed's cost scales with the element count, so its deadline does too.
          measured.elements = source.querySelectorAll('*').length
          measured.budgetMs = embedBudgetMs(measured.elements)
          restartDeadline(measured.budgetMs)
          const css = await embedSvgHtml([source.documentElement], { strict: options.strict, signal: options.signal })
          const copy = source.documentElement.cloneNode(true) as HTMLElement
          // Computed styles and the standard font/pseudo rules now replace the
          // document stylesheets. Keeping those sheets would re-evaluate their
          // root/media rules in the host and leak document rules into the app.
          copy.querySelectorAll('style,link,script,base,meta').forEach(node => node.remove())
          for (const element of [copy, ...copy.querySelectorAll('*')]) {
            for (const attribute of [...element.attributes]) {
              if (/^on/i.test(attribute.name)) element.removeAttribute(attribute.name)
            }
          }
          const style = source.createElement('style')
          style.textContent = css
          copy.querySelector('head')!.append(style)
          return copy
        })
      } catch (error) {
        throw embedFailure(error, measured, performance.now() - started)
      }
    }, node => node.cloneNode(true) as HTMLElement)
  }

  /** Embed ahead of the tiles, so no tile's export deadline pays for the one-time embed. */
  async warmExport(shape: HtmlSnapshotShape, options: { strict?: boolean; signal?: AbortSignal }): Promise<void> {
    await this.embedded(shape, options)
  }

  async toSvg(shape: HtmlSnapshotShape, context: SvgExportContext) {
    const { w, h, cssW, cssH } = shape.props
    const root = await this.embedded(shape, context)
    // The outer viewport clips exactly like HtmlSnapshotBody's container;
    // scaling is outside the HTML, preserving its own recorded transform.
    // No opt-in class: the standard embedding pass has already run once.
    return <svg width={w} height={h} overflow="hidden">
      <g transform={`scale(${cssW > 0 ? w / cssW : 1})`}>
        <foreignObject width={cssW} height={cssH} ref={element => {
          if (element) element.replaceChildren(root)
        }} />
      </g>
    </svg>
  }

  getIndicatorPath(shape: HtmlSnapshotShape) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: HtmlSnapshotShape) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}
