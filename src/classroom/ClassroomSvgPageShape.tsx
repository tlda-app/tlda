/* eslint-disable react-refresh/only-export-components -- tldraw constructs this shape utility; its component is private. */
import { useContext, useEffect, useState } from 'react'
import { AssetRecordType, BaseBoxShapeUtil, HTMLContainer, useEditor, useValue, type TLBaseShape } from 'tldraw'
import { customShapeSchemas } from '../../shared/document-shape-schemas.mjs'
import { recordedSvgPages } from '../../shared/recorded-svg-page.mjs'
import { STORE_HTTP } from '../activeConfig'
import { RecordingDocumentContext } from '../recording/RecordingDocumentContext'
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
  const recording = useContext(RecordingDocumentContext)
  const dark = useValue('recorded SVG theme', () => editor.user.getIsDarkMode(), [editor])
  const version = useValue('recorded SVG version', () => shape.props.compareHash7 || shape.props.compareRef
    || (editor.getShape('shape:doc-version--sentinel' as RecordedSvgPage['id'])?.props as { commitHash?: string } | undefined)?.commitHash || '',
  [editor, shape.props.compareHash7, shape.props.compareRef])
  const carried = useValue('recorded SVG asset', () => {
    const asset = editor.getAsset(AssetRecordType.createId(String(shape.id).replace(/^shape:/, '')))
    return asset?.type === 'image' && asset.props.mimeType === 'image/svg+xml' && /^data:image\/svg\+xml[;,]/i.test(asset.props.src || '') ? asset.props.src : null
  }, [editor, shape.id])
  const key = carried || `${recording?.doc || ''}/${shape.id}/${version}`
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [loadedKey, setLoadedKey] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    const load = async () => {
      if (carried) {
        const response = await fetch(carried, { signal: abort.signal })
        return response.text()
      }
      if (!recording || !/^[a-f0-9]{7,40}$/i.test(version)) throw new Error('The saved SVG page has no recording document/version identity or carried SVG bytes.')
      const source = recording.recordings.find(take => recordedSvgPages(take.recording, shape.id).some(page => page.shapeId === shape.id && page.version === version))
      if (!source) throw new Error('The saved SVG page/version has no original readable recording carrier.')
      const kind = recording.privateDraft ? 'recording-draft' : 'recording'
      const target = new URL(`${STORE_HTTP}/api/projects/${encodeURIComponent(recording.doc)}/${kind}/${encodeURIComponent(source.id)}/svg-page`)
      target.searchParams.set('shape', shape.id); target.searchParams.set('version', version)
      const response = await fetch(target.href, { signal: abort.signal })
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}))
        throw new Error(detail.error || `The retained SVG page returned HTTP ${response.status}.`)
      }
      return response.text()
    }
    void load().then(value => { if (!abort.signal.aborted) { setText(value); setError(''); setLoadedKey(key) } })
      .catch(failure => { if (!abort.signal.aborted) { setText(null); setError(failure.message); setLoadedKey(key) } })
    return () => abort.abort()
  }, [recording, version, carried, key, shape.id, attempt])
  let html = ''
  try { if (text && loadedKey === key) html = recordedSvgPageHtml(text, dark ? '#eee' : '#222') } catch (failure) { return <HTMLContainer><span role="alert">{(failure as Error).message}</span></HTMLContainer> }
  if (loadedKey !== key) return <HTMLContainer><span role="status">Loading retained SVG page…</span></HTMLContainer>
  if (error || !html) return <HTMLContainer><span role={error ? 'alert' : 'status'}>{error || 'Loading recorded SVG page…'}</span>{error && <button type="button" onClick={() => retry(value => value + 1)}>Retry page</button>}</HTMLContainer>
  return <HtmlSnapshotBody shape={{ id: shape.id, type: 'html-snapshot', props: { w: shape.props.w, h: shape.props.h,
    cssW: shape.props.w, cssH: shape.props.h, html, label: `Recorded page ${shape.props.pageIndex + 1}` } }} />
}
