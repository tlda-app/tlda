/* eslint-disable react-refresh/only-export-components -- tldraw constructs this shape utility; its component is private. */
import { useContext, useEffect, useState } from 'react'
import { AssetRecordType, BaseBoxShapeUtil, HTMLContainer, useEditor, useValue, type TLBaseShape } from 'tldraw'
import { customShapeSchemas } from '../../shared/document-shape-schemas.mjs'
import { STORE_HTTP } from '../activeConfig'
import { RecordingDocumentContext } from '../recording/RecordingDocumentContext'
import { getSvgText } from '../stores/svgTextStore'
import { getPageUrl } from '../stores/pageUrlStore'
import { recordedSvgPageHtml } from '../svgPageSurface'
import { HtmlSnapshotBody } from '../shapes/HtmlSnapshotBody'

type RecordedSvgPage = TLBaseShape<'svg-page', { w: number; h: number; pageIndex: number; version?: number; compareRef?: string; compareHash7?: string }>

/** Existing SVG records retain a real read-only renderer in both player kinds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class ClassroomSvgPageShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'svg-page' as const
  static override props = customShapeSchemas['svg-page'].props
  getDefaultProps() { return { w: 800, h: 1035, pageIndex: 0 } }
  override canEdit = () => false
  override canResize = () => false
  override canBind = () => false
  component(shape: RecordedSvgPage) { return <RecordedSvgPageBody shape={shape} /> }
  backgroundComponent() { return <div className="svg-page-background" /> }
  getIndicatorPath(shape: RecordedSvgPage) { const path = new Path2D(); path.rect(0, 0, shape.props.w, shape.props.h); return path }
  indicator(shape: RecordedSvgPage) { return <rect width={shape.props.w} height={shape.props.h} /> }
}

function RecordedSvgPageBody({ shape }: { shape: RecordedSvgPage }) {
  const editor = useEditor()
  const documentKey = useContext(RecordingDocumentContext)
  const dark = useValue('recorded SVG theme', () => editor.user.getIsDarkMode(), [editor])
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    const load = async () => {
      // Use a carried page asset when present, under the page asset ID named
      // by createSvgDocumentLayout/loadSvgDocument. Current lazy pages instead
      // use the SVG text store or their entitled rendering list below.
      const asset = editor.getAsset(AssetRecordType.createId(String(shape.id).replace(/^shape:/, '')))
      const carried = asset?.type === 'image' && asset.props.mimeType === 'image/svg+xml' && asset.props.src
      if (carried && /^data:image\/svg\+xml[;,]/i.test(carried)) {
        const response = await fetch(carried, { signal: abort.signal })
        return response.text()
      }
      const cached = getSvgText(shape.id)
      if (cached) return cached
      if (!documentKey) throw new Error('The saved SVG page has no recording document identity.')
      let url = getPageUrl(shape.props.pageIndex)
      if (url) {
        const existing = new URL(url, window.location.href)
        const base = new URL(`${STORE_HTTP}/docs/${encodeURIComponent(documentKey)}/`)
        if (existing.origin !== base.origin || !existing.pathname.startsWith(base.pathname)) url = undefined
      }
      // A player opened on its own need not have run the writing loader. Use
      // the entitled rendering list; never derive a filename from its project.
      if (!url) {
        const response = await fetch(`${STORE_HTTP}/docs/${encodeURIComponent(documentKey)}/page-info.json`, { signal: abort.signal })
        if (!response.ok) throw new Error(`The recorded SVG page list returned HTTP ${response.status}.`)
        const pages = await response.json()
        const page = Array.isArray(pages) && pages.filter(page => typeof page.file === 'string' && /\.svg$/i.test(page.file))[shape.props.pageIndex]
        if (!page || page.file.startsWith('/') || page.file.split('/').includes('..')) throw new Error(`No SVG file is recorded for page ${shape.props.pageIndex + 1} of ${documentKey}.`)
        url = `${STORE_HTTP}/docs/${encodeURIComponent(documentKey)}/${page.file.split('/').map(encodeURIComponent).join('/')}`
      }
      const target = new URL(url, window.location.href)
      const hash = shape.props.compareHash7 || shape.props.compareRef?.slice(0, 7)
      if (hash) {
        if (!/^[a-f0-9]{7,40}$/i.test(hash)) throw new Error('The saved comparison has no immutable SVG version.')
        const file = target.pathname.slice(target.pathname.lastIndexOf('/') + 1)
        target.href = `${STORE_HTTP}/docs/${encodeURIComponent(documentKey)}/history/shadow-${hash}/${file}`
      } else {
        const sentinel = editor.getCurrentPageShapes().find(record => (record.type as string) === 'doc-version')
        const version = (sentinel?.props as { commitHash?: string } | undefined)?.commitHash
        if (version && version !== 'unknown') target.searchParams.set('v', version.slice(0, 7))
      }
      const response = await fetch(target.href, { signal: abort.signal })
      if (!response.ok) throw new Error(`The recorded SVG page returned HTTP ${response.status}.`)
      return response.text()
    }
    void load().then(value => { if (!abort.signal.aborted) { setText(value); setError('') } })
      .catch(failure => { if (!abort.signal.aborted) setError(failure.message) })
    return () => abort.abort()
  }, [documentKey, editor, shape.id, shape.props.pageIndex, shape.props.compareRef, shape.props.compareHash7, attempt])
  let html = ''
  try { if (text) html = recordedSvgPageHtml(text, dark ? '#eee' : '#222') } catch (failure) { return <HTMLContainer><span role="alert">{(failure as Error).message}</span></HTMLContainer> }
  if (error || !html) return <HTMLContainer><span role={error ? 'alert' : 'status'}>{error || 'Loading recorded SVG page…'}</span>{error && <button type="button" onClick={() => retry(value => value + 1)}>Retry page</button>}</HTMLContainer>
  return <HtmlSnapshotBody shape={{ id: shape.id, type: 'html-snapshot', props: { w: shape.props.w, h: shape.props.h,
    cssW: shape.props.w, cssH: shape.props.h, html, label: `Recorded page ${shape.props.pageIndex + 1}` } }} />
}
