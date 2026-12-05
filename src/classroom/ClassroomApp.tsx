/* eslint-disable react-hooks/set-state-in-effect -- These effects reconcile the external Classroom session, requested document and media loader. Their state resets are bounded by those inputs, rather than derived from a render. Keep them with the corresponding subscriptions until those external loaders expose a subscribable state. */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tldraw, AssetRecordType, createShapeId, type Editor, type TLShape, type TLShapePartial } from 'tldraw'
import { useSync } from '@tldraw/sync'
import { unzipSync, strFromU8 } from 'fflate'
import { parse as parseYaml } from 'yaml'
import { DATABASE_HTTP, STORE_HTTP, STORE_WS, LICENSE_KEY, ACTIVE_CONFIG } from '../activeConfig'
import { INLINE_ASSETS } from '../inlineAssets'
import { appendToken } from '../authToken'
import { classroomApi, type Assignment, type ClassroomIdentity, type ClassRoomAccess, type CourseStatus, type Submission } from './api'
import { classroomCourseId, readClassroomToken, rememberClassroomToken } from './classroomToken'
import { CLASSROOM_SESSION_READY } from './privateTransport'
import { ClassroomReaderConnection } from './ClassroomReaderConnection'
import { CLASSROOM_BINDING_UTILS, CLASSROOM_SHAPE_UTILS, CLASSROOM_TOOLS } from './classroomShapeUtils'
import { AnnotationLayerCanvas } from './AnnotationLayerCanvas'
import { pageRoomId, studentOverlayRoomId } from './studentOverlayRoom'
import { StickyBar } from '../sticky/StickyBar'
import { setMarkingLayerEditor } from './markingSelection'
import { ClassroomMarking } from './ClassroomMarking'
import { fetchManifest, FILES_BASE } from '../pageSource'
import { ClassroomDeviceTransferSettings } from './ClassroomDeviceTransfer'
import { saveSticky } from '../sticky/stickySession'
import { useClassroomAnchors } from './useClassroomAnchors'
import { ClassroomRegistration } from './ClassroomRegistration'
import { ClassroomLecture } from './ClassroomLecture'
import { blobToDataUrl, getImageDimensions } from '../loaders/imageLoader'
import { PAGE_GAP } from '../layoutConstants'
import { ClassroomNavigation, classroomReaderKey } from './ClassroomNavigation'
import { solutionEntry } from './solutionEntry'
import { ClassroomDeckNavigator } from './ClassroomDeck'
import { handedInBeside, receivedPage } from './handedInBeside'
import { FormatToolbar } from '../toolbar/FormatToolbar'
import { BookLayersControl } from './BookLayersControl'
import { presentationPath } from '../presentationRoute'
import { PublishedBookContext, usePublicationPageInfo } from './usePublicationPageInfo'

const PublishedBookPanel = lazy(() => import('./PublishedBookPanel'))

export interface ClassroomPage { documentKey: string; file: string; width?: number; height?: number; fixedSize?: boolean; title?: string; sourceUrl?: string; anchor?: string;
  /** The page's published declaration, as page-info records it: a posted solution says `variant: 'solutions'` and names its source. */
  variant?: string; source?: { file?: string } }
const params = () => new URLSearchParams(window.location.search)
/** This page's address in the registration workspace, which links back here once registered. */
const registrationHref = () => {
  const url = new URL(window.location.href)
  url.searchParams.set('workspace', 'classroom-register')
  return url.href
}
const documentUrl = (page: ClassroomPage) => page.sourceUrl || `${STORE_HTTP}/docs/${encodeURIComponent(page.documentKey)}/${page.file.split('/').map(encodeURIComponent).join('/')}`
const annotationVisibility = (shape: TLShape) => ['html-page', 'svg-page', 'doc-version', 'doc-clip', 'inline-doc'].includes(shape.type as string) || (shape.type as string).startsWith('fleet-') ? 'hidden' as const : 'inherit' as const
// Testing's presentation chrome (SvgDocument): no page, main or share menus, no
// cursor chat, and the compact layout that folds the style panel into the toolbar.
const readerComponents = { PageMenu: null, MainMenu: null, SharePanel: null, CursorChatBubble: null,
  Toolbar: () => <FormatToolbar toolIds={['select', 'draw', 'highlight', 'eraser']} /> }

export async function openClassroomPage(): Promise<ClassroomPage | null> {
  const documentKey = params().get('document')
  const file = params().get('file')
  const anchor = window.location.hash.slice(1)
  if (documentKey && file && !params().get('location') && !file.startsWith('/') && !file.split('/').includes('..')) return { documentKey, file, anchor }
  const location = params().get('location')
  const privateProject = params().get('privateProject')
  if (!location || location.startsWith('/') || location.split('/').includes('..')) return null
  if (privateProject) return { documentKey: privateProject, file: location, anchor }
  if (ACTIVE_CONFIG.pages !== 'files') return null
  const documents = await fetchManifest()
  const names = Object.keys(documents)
  if (names.length !== 1) throw new Error('This published reader does not name one document.')
  const base = new URL(FILES_BASE, window.location.href)
  const target = new URL(location, base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname) || target.search || target.hash) throw new Error('The requested page is outside this published reader.')
  // The publication's page-info declares a deck's slide size; use it.
  const pageInfo = await fetch(`${FILES_BASE}page-info.json`).then(response => response.ok ? response.json() : []).catch(() => [])
  const declared = Array.isArray(pageInfo) ? pageInfo.find(entry => entry?.file === location) : null
  if (declared?.variant === 'slides' && declared.width > 0 && declared.height > 0)
    return { documentKey: names[0], file: location, sourceUrl: target.href, width: declared.width, height: declared.height, fixedSize: true, anchor }
  // A posted solution keeps its declaration, which pairs it with the reader's own hand-in.
  if (declared?.variant === 'solutions')
    return { documentKey: names[0], file: location, sourceUrl: target.href, width: 1041, anchor, variant: declared.variant, source: declared.source }
  // A copied heading link owns its destination. On reload the hash follows the
  // reader; the chapter's persisted camera remembers the precise place.
  const returning = window.history.state?.tldaReaderRoom === classroomReaderKey(names[0], location)
  return { documentKey: names[0], file: location, sourceUrl: target.href, width: 1041, anchor: returning ? undefined : anchor }
}

export function ClassroomApp() {
  const [identity, setIdentity] = useState<ClassroomIdentity | null>(null)
  const [status, setStatus] = useState<CourseStatus | null>(null)
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const [assignmentId, setAssignmentId] = useState(params().get('assignment') || '')
  const [studentId, setStudentId] = useState(params().get('student') || '')
  const [submission, setSubmission] = useState<Submission | null>(null)
  const [page, setPage] = useState<ClassroomPage | null>(null)
  const [routeReady, setRouteReady] = useState(false)
  const [heldCredential, setHeldCredential] = useState('')
  const [busy, setBusy] = useState(false)
  const courseId = classroomCourseId()
  const assignment = status?.assignments.find(row => row.id === assignmentId)
  const reload = useCallback(() => refresh(value => value + 1), [])
  useEffect(() => {
    const url = new URL(window.location.href)
    const credential = url.searchParams.get('classroomToken')
    if (credential) { rememberClassroomToken(courseId, credential); url.searchParams.delete('classroomToken'); history.replaceState(null, '', url) }
    window.addEventListener(CLASSROOM_SESSION_READY, reload)
    return () => window.removeEventListener(CLASSROOM_SESSION_READY, reload)
  }, [courseId, reload])
  useEffect(() => {
    const transfer = params().get('transfer')
    if (!transfer) return
    let cancelled = false
    setBusy(true)
    void classroomApi.redeemDeviceTransfer(courseId, transfer).then(result => {
      if (cancelled) return
      rememberClassroomToken(courseId, result.enrollmentToken)
      const url = new URL(window.location.href)
      url.searchParams.delete('transfer'); url.searchParams.delete('workspace')
      history.replaceState(null, '', url); reload()
    }).catch(failure => { if (!cancelled) setError(failure.message) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [courseId, reload])
  useEffect(() => {
    let cancelled = false
    setError('')
    void classroomApi.me().then(async actor => {
      const next = await classroomApi.status(actor.courseId)
      if (!cancelled) { setIdentity(actor); setStatus(next) }
    }).catch(failure => {
      if (cancelled) return
      setIdentity(null); setStatus(null)
      // 401 with no credential held is "not signed in", which the credential
      // form below already says; only a held credential being refused is news.
      if (failure.status !== 401) setError(failure.message)
      else if (readClassroomToken(courseId)) setError('This Classroom credential was not accepted.')
    })
    return () => { cancelled = true }
  }, [revision, courseId])
  useEffect(() => {
    if (!identity || !assignmentId) { setSubmission(null); return }
    if (identity.role === 'instructor' && !studentId) return
    let cancelled = false
    void (identity.role === 'student' ? classroomApi.mySubmission(assignmentId) : classroomApi.submission(assignmentId, studentId))
      .then(value => { if (!cancelled) { setSubmission(value); setPage(current => current?.documentKey === assignment?.solutionsDocKey ? current : receivedPage(value)) } })
      .catch(failure => { if (!cancelled) { setSubmission(null); setError(failure.message) } })
    return () => { cancelled = true }
  }, [identity, assignmentId, studentId, revision, assignment?.solutionsDocKey])
  useEffect(() => {
    let cancelled = false
    void openClassroomPage().then(page => { if (!cancelled) { setPage(page); setRouteReady(true) } })
      .catch(failure => { if (!cancelled) setError(failure.message) })
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!routeReady) return
    const url = new URL(window.location.href)
    for (const [key, value] of Object.entries({ assignment: assignmentId, student: identity?.role === 'instructor' ? studentId : '',
      document: page?.sourceUrl ? '' : page?.documentKey || '', file: page?.sourceUrl ? '' : page?.file || '', location: page?.sourceUrl ? page.file : '', privateProject: '' })) {
      if (value) url.searchParams.set(key, value)
      else url.searchParams.delete(key)
    }
    url.hash = page?.anchor || ''
    history.replaceState(null, '', url)
  }, [assignmentId, studentId, identity, page, routeReady])
  useEffect(() => {
    if (assignmentId || !status || !page) return
    const matches = status.assignments.filter(row => row.solutionsDocKey === page.documentKey
      && row.bookPageFile?.replace(/^_book\//, '') === page.file)
    if (matches.length === 1) setAssignmentId(matches[0].id)
  }, [assignmentId, status, page])
  const openSolutions = async (row: Assignment) => {
    if (!row.solutionsDocKey || !row.bookPageFile) return
    if (!await saveSticky()) return
    if (identity?.role === 'student') {
      // The server applies the same submitted/enrolled solution entitlement.
      await classroomApi.mySubmission(row.id)
    }
    setPage(await solutionEntry(row, { storeBase: STORE_HTTP,
      privateDocument: page?.documentKey === row.solutionsDocKey && !page.sourceUrl ? page.documentKey : undefined,
      publicationBase: ACTIVE_CONFIG.pages === 'files' ? new URL(FILES_BASE, window.location.href).href : undefined }))
    setError('')
  }
  const upload = async (file: File) => {
    setBusy(true); setError('')
    try {
      if (!await saveSticky()) return
      let destination = assignmentId
      const sourceFiles = unzipSync(new Uint8Array(await file.arrayBuffer()), { filter: entry => !entry.name.startsWith('__MACOSX/') && /\.qmd$/i.test(entry.name) })
      // A handout folder carries more than its homework document (the shared
      // code and style it includes are .qmd too), so the homework is the
      // document whose front matter names one; the rest name nothing.
      const named = Object.values(sourceFiles).flatMap(bytes => {
        const header = strFromU8(bytes).match(/^---\s*\r?\n([\s\S]*?)\r?\n---/)
        let metadata: Record<string, unknown> | null = null
        try { metadata = header ? parseYaml(header[1]) : null } catch { metadata = null }
        return metadata?.['tlda-classroom-assignment'] ? [metadata] : []
      })
      if (named.length > 1) throw new Error('The built hand-in has more than one document naming a homework. Nothing was uploaded.')
      if (named.length === 1) {
        const metadata = named[0]
        if (typeof metadata['tlda-classroom-assignment'] !== 'string') throw new Error('The built hand-in does not name one homework identifier.')
        if (metadata['tlda-classroom-server'] && new URL(String(metadata['tlda-classroom-server'])).origin !== new URL(DATABASE_HTTP).origin)
          throw new Error('This built hand-in names a different Classroom server. Nothing was uploaded.')
        destination = metadata['tlda-classroom-assignment']
      }
      if (!destination) throw new Error('The built hand-in does not name its homework. Choose the homework before uploading.')
      const next = identity?.role === 'instructor'
        ? await classroomApi.uploadForStudent(destination, studentId, file)
        : await classroomApi.uploadMine(destination, file)
      setAssignmentId(destination); setSubmission(next); setPage(receivedPage(next)); reload()
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  // A document page is a reading and presenting surface: its strip carries the
  // homework controls only when the page belongs to a homework. The course view
  // (no page) keeps every control.
  const homeworkInView = !page || !!assignment
  if (params().get('workspace') === 'classroom-register') return <ClassroomRegistration />
  return <ClassroomReaderConnection><main className="classroom-app">
    <header className="classroom-toolbar">
      <strong>{status?.course.title || 'Classroom'}</strong>
      {page && <button type="button" onClick={() => void saveSticky().then(saved => { if (saved) { setPage(null); setAssignmentId(''); setSubmission(null); reload() } })}>Course</button>}
      {identity && <span>{identity.role === 'student' ? identity.displayName || 'Your work' : 'Instructor'}</span>}
      {identity?.role === 'instructor' && status && homeworkInView && <label>Student <select aria-label="Student" value={studentId} onChange={event => {
        const id = event.target.value; void saveSticky().then(saved => { if (saved) setStudentId(id) })
      }}><option value="">Choose student</option>{status.rows.map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></label>}
      {status && homeworkInView && <label>Homework <select aria-label="Homework" value={assignmentId} onChange={event => {
        const id = event.target.value; void saveSticky().then(saved => { if (saved) { setAssignmentId(id); setPage(null); setSubmission(null) } })
      }}>
        <option value="">Choose homework</option>{status.assignments.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
      </select></label>}
      {identity && homeworkInView && <label>Hand-in <input aria-label="Built hand-in ZIP" type="file" accept=".zip" disabled={busy || (identity.role === 'instructor' && !studentId)} onChange={event => { const file = event.target.files?.[0]; if (file) void upload(file); event.target.value = '' }} /></label>}
      {submission && <button type="button" onClick={() => setPage(receivedPage(submission))}>{identity?.role === 'instructor' ? 'Open handed-in work' : 'Open your handed-in work'}</button>}
      {assignment?.solutionsDocKey && <button type="button" onClick={() => void openSolutions(assignment).catch(failure => setError(failure.message))}>{identity?.role === 'instructor' ? 'Open solution page' : 'Open your returned homework'}</button>}
      {assignment && <span>{assignment.dueAt ? `Due ${new Date(assignment.dueAt).toLocaleString()}` : 'No recorded deadline'}</span>}
      {page && ACTIVE_CONFIG.publicationUrl && !page.file.startsWith('received/') && !page.documentKey.startsWith('submission-')
        && <a href={new URL(page.file.replace(/^(?:app|_book)\//, ''), ACTIVE_CONFIG.publicationUrl).href}
          onClick={event => { event.currentTarget.hash = location.hash }}>Static</a>}
      {!identity && <a href={registrationHref()}>Register for this class</a>}
      {!identity && <form className="classroom-credential" onSubmit={event => { event.preventDefault(); rememberClassroomToken(courseId, heldCredential.trim()); setHeldCredential(''); reload() }}>
        <label>Continue with your existing Classroom credential <input aria-label="Existing Classroom credential" type="password" value={heldCredential} onChange={event => setHeldCredential(event.target.value)} autoComplete="off" /></label>
        <button type="submit" disabled={!heldCredential.trim()}>Continue</button>
      </form>}
    </header>
    {error && <div role="alert" className="classroom-message">{error}<button type="button" onClick={routeReady ? reload : () => window.location.reload()}>Retry connection</button></div>}
    {identity && !page && <details className="classroom-device-settings"><summary>Classroom access</summary><ClassroomDeviceTransferSettings /></details>}
    {!page && status && <section className="classroom-gradebook"><table><thead><tr><th>Student</th>{status.assignments.map(row => <th key={row.id}>{row.title}</th>)}</tr></thead>
      <tbody>{status.rows.map(row => <tr key={row.id}><th>{row.displayName}</th>{status.assignments.map(assignment => {
        const cell = row.assignments.find(cell => cell.assignmentId === assignment.id)
        return <td key={assignment.id}><button type="button" disabled={!cell?.contentRef} onClick={() => { setStudentId(row.id); setAssignmentId(assignment.id); reload() }}>{cell?.state === 'not-submitted' || !cell ? 'Not handed in' : cell.state}</button></td>
      })}</tr>)}</tbody></table></section>}
    {page && <ClassroomDocument key={`${page.documentKey}/${page.file}`} page={page} beside={handedInBeside(page, identity?.role, assignment, submission)} identity={identity} assignment={assignment}
      submission={submission} status={status} onStudent={setStudentId} onPage={setPage}
      onOpenSolution={() => assignment ? openSolutions(assignment) : Promise.resolve()} />}
  </main></ClassroomReaderConnection>
}

function SyncedLayer({ roomId, documentEditor, target, onEditor, visible = true }: { roomId: string; documentEditor: Editor | null;
  target: boolean; onEditor?: (editor: Editor) => void; visible?: boolean }) {
  const uri = useMemo(() => () => appendToken(`${STORE_WS}/sync/${roomId}`), [roomId])
  const store = useSync({ uri, shapeUtils: CLASSROOM_SHAPE_UTILS, bindingUtils: CLASSROOM_BINDING_UTILS, assets: INLINE_ASSETS })
  const [editor, setEditor] = useState<Editor | null>(null)
  useClassroomAnchors(editor, documentEditor)
  return <AnnotationLayerCanvas store={store} shapeUtils={CLASSROOM_SHAPE_UTILS} tools={CLASSROOM_TOOLS} bookEditor={documentEditor}
    shapeVisibility={annotationVisibility} visible={visible} isWriteTarget={target} onEditorMount={editor => { setEditor(editor); onEditor?.(editor) }} />
}

export function ClassroomDocument({ page, beside = null, identity, assignment, submission, status, onStudent, onPage, onOpenSolution }: {
  page: ClassroomPage; beside?: ClassroomPage | null; identity: ClassroomIdentity | null; assignment?: Assignment; submission: Submission | null; status: CourseStatus | null;
  onStudent: (studentId: string) => void; onPage: (page: ClassroomPage) => void; onOpenSolution: () => Promise<void>;
}) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const [mine, setMine] = useState<Editor | null>(null)
  const [common, setCommon] = useState<Editor | null>(null)
  const [commonEnabled, setCommonEnabled] = useState(false)
  const [mineVisible, setMineVisible] = useState(true)
  const [classRoom, setClassRoom] = useState<{ identity: ClassroomIdentity; documentKey: string; capability: ClassRoomAccess | null; error?: string } | null>(null)
  const [target, setTarget] = useState<'mine' | 'common'>('mine')
  const [mediaError, setMediaError] = useState('')
  const [mediaReady, setMediaReady] = useState(false)
  const [mediaProgress, setMediaProgress] = useState('Loading document…')
  const [mediaAttempt, retryMedia] = useState(0)
  const media = /\.(?:pdf|png|jpe?g|webp)$/i.test(page.file)
  const book = usePublicationPageInfo(!!page.sourceUrl, 'book')
  const owner = identity?.role === 'student' ? identity.studentId : identity?.instructorId
  const roomId = `doc-${page.documentKey}`
  const currentClassRoom = classRoom?.identity === identity && classRoom?.documentKey === page.documentKey ? classRoom : null
  const classAccess = currentClassRoom?.capability?.roomId === roomId ? currentClassRoom.capability.access : null
  const commonActive = !!identity && !!classAccess && commonEnabled
  const writeTarget = commonActive && classAccess === 'write' && target === 'common' ? 'common' : 'mine'
  // A static site is one document, and each page opens alone at the canvas
  // origin, so its layers are the page's own: without the page part, ink drawn
  // on one deck shows on every other. A posted solution keeps the book's
  // layers, where marking pairs it with the reader's hand-in.
  const layerRoomId = page.sourceUrl && page.variant !== 'solutions' ? pageRoomId(roomId, page.file) : roomId
  const mineRoom = owner ? studentOverlayRoomId(layerRoomId, owner) : null
  const shapeId = useMemo(() => createShapeId(`classroom-${encodeURIComponent(page.file)}`), [page.file])
  const besideShapeId = useMemo(() => createShapeId(`classroom-beside-${encodeURIComponent(page.file)}`), [page.file])
  const besideUrl = beside && !media ? appendToken(documentUrl(beside)) : ''
  const besideWidth = beside?.width || 800
  const targetMine = useCallback(() => { setMineVisible(true); setTarget('mine') }, [])
  useEffect(() => {
    let cancelled = false
    setClassRoom(null); setCommonEnabled(false); setCommon(null); targetMine()
    if (identity) void classroomApi.classRoom(page.documentKey).then(capability => {
      if (!cancelled) setClassRoom({ identity, documentKey: page.documentKey, capability })
    }).catch(failure => {
      if (!cancelled) setClassRoom({ identity, documentKey: page.documentKey, capability: null, error: failure.message })
    })
    return () => { cancelled = true }
  }, [identity, page.documentKey, targetMine])
  const freshChapterEditor = useRef<Editor | null>(null)
  const chapter = !!page.sourceUrl && !page.fixedSize && !media && !beside
  const readerKey = classroomReaderKey(page.documentKey, page.file)
  const navigation = useMemo(() => ({ anchor: page.anchor, addressShape: shapeId,
    chapterKey: chapter ? readerKey : undefined,
    initializeChapterCamera: chapter ? (reader: Editor, left: number, width: number, top: number) => {
      if (freshChapterEditor.current !== reader) return
      freshChapterEditor.current = null
      const viewport = reader.getViewportScreenBounds()
      const z = Math.min(1, Math.max(0.1, (viewport.w - 16) / width))
      reader.setCamera({ x: (viewport.w / z - width) / 2 - left, y: 16 / z - top, z })
    } : undefined,
    fixedSize: page.fixedSize && page.width && page.height ? { w: page.width, h: page.height } : undefined, open: (source: string, path: string, anchor: string | null, title: string | null) => {
    void (async () => {
      const target = new URL(path, source)
      const base = page.sourceUrl ? new URL(FILES_BASE, window.location.href)
        : new URL(`${STORE_HTTP}/docs/${encodeURIComponent(page.documentKey)}/`)
      if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname) || target.username || target.password)
        throw new Error('This link is outside the current Classroom document.')
      if (!await saveSticky()) return
      if (!/\.(?:html?|pdf|png|jpe?g|webp)$/i.test(target.pathname)) { target.search = ''; target.hash = anchor || ''; window.open(appendToken(target.href), '_blank', 'noopener'); return }
      onPage({ documentKey: page.documentKey, file: decodeURIComponent(target.pathname.slice(base.pathname.length)),
        ...(page.sourceUrl ? { sourceUrl: `${target.origin}${target.pathname}` } : {}), title: title || undefined, anchor: anchor || undefined })
    })().catch(failure => setMediaError(failure.message))
  } }), [page, onPage, shapeId, chapter, readerKey])
  const openTocPage = async (file: string, anchor?: string) => {
    if (!await saveSticky()) return
    if (file === page.file) {
      onPage({ ...page, anchor: anchor ?? '' })
      window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
      return
    }
    // Open through the published reader entry. It resolves deck dimensions,
    // solution entitlement and the destination page's own annotation rooms.
    const url = new URL(presentationPath('app', page.documentKey, file, 'files', FILES_BASE), window.location.href)
    url.searchParams.set('course', classroomCourseId())
    url.hash = anchor || ''
    window.location.assign(url)
  }
  useEffect(() => {
    if (!editor || !media) return
    const abort = new AbortController()
    setMediaReady(false); setMediaError('')
    void (async () => {
      const response = await fetch(documentUrl(page), { signal: abort.signal, redirect: 'error' })
      if (!response.ok) throw new Error(`The finished document returned HTTP ${response.status}.`)
      const width = page.width || 800
      let top = 16
      const add = (image: { src: string; width: number; height: number; index: number }) => {
        abort.signal.throwIfAborted()
        const assetId = AssetRecordType.createId(`${shapeId}-asset-${image.index}`)
        const id = createShapeId(`${shapeId}-page-${image.index}`)
        const asset = { id: assetId, typeName: 'asset' as const, type: 'image' as const, meta: {}, props: {
          name: `${page.file} · ${image.index + 1}`, src: image.src, w: image.width, h: image.height, mimeType: image.src.match(/^data:([^;,]+)/)?.[1] || 'image/png', isAnimated: false,
        } }
        editor.store.put([asset])
        const existing = editor.getShape(id)
        if (existing) editor.updateShape({ id, type: 'image', x: 16, y: top, props: { assetId, w: image.width, h: image.height } })
        else editor.createShape({ id, type: 'image', x: 16, y: top, isLocked: true, props: { assetId, w: image.width, h: image.height } })
        top += image.height + PAGE_GAP
        if (image.index === 0 && !existing)
          editor.setCamera({ x: 0, y: 0, z: Math.max(0.1, Math.min(1, (editor.getViewportScreenBounds().w - 220) / width)) })
      }
      if (/\.pdf$/i.test(page.file)) {
        const { pdfPages } = await import('./pdfPages')
        for await (const image of pdfPages(new Uint8Array(await response.arrayBuffer()), width, abort.signal)) { add(image); setMediaProgress(`Loaded page ${image.index + 1} of ${image.total}`) }
      } else {
        const src = await blobToDataUrl(await response.blob())
        const dimensions = await getImageDimensions(src)
        add({ src, index: 0, width, height: dimensions.height * width / dimensions.width })
      }
      setMediaReady(true)
    })().catch(failure => { if (!abort.signal.aborted) setMediaError(failure.message) })
    return () => abort.abort()
  }, [editor, media, page, shapeId, mediaAttempt])
  // The handed-in page sits to the LEFT of the solution, so the solution page
  // keeps the place its returned marks were drawn against.
  useEffect(() => {
    if (!editor) return
    const existing = editor.getShape(besideShapeId)
    if (!besideUrl) { if (existing) editor.run(() => editor.deleteShape(besideShapeId), { ignoreShapeLock: true }); return }
    const main = editor.getShape(shapeId) as unknown as { props: { w: number; h: number } } | undefined
    const x = 16 - besideWidth - PAGE_GAP
    if (existing) editor.run(() => editor.updateShape({ id: besideShapeId, type: 'html-page', x, y: 16, props: { url: besideUrl } } as unknown as TLShapePartial), { ignoreShapeLock: true })
    else {
      editor.createShape({ id: besideShapeId, type: 'html-page', x, y: 16, isLocked: true,
        props: { w: besideWidth, h: main?.props.h || 1100, url: besideUrl } } as unknown as TLShapePartial)
      const span = besideWidth + PAGE_GAP + (page.width || 800)
      editor.setCamera({ x: besideWidth + PAGE_GAP, y: 0, z: Math.max(0.1, Math.min(1, (editor.getViewportScreenBounds().w - 220) / span)) })
    }
  }, [editor, besideShapeId, besideUrl, besideWidth, shapeId, page.width])
  useEffect(() => {
    if (identity?.role !== 'instructor' || !mine) return
    setMarkingLayerEditor(mine)
    return () => setMarkingLayerEditor(null)
  }, [mine, identity])
  useEffect(() => {
    const targetEditor = writeTarget === 'mine' ? mine : common
    if (!editor || !targetEditor) return
    const save = editor.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
      if (source !== 'user' || shape.isLocked || (shape.type as string) === 'html-page') return
      editor.store.remove([shape.id]); targetEditor.store.put([shape])
    })
    return save
  }, [editor, mine, common, writeTarget])
  return <ClassroomNavigation.Provider value={navigation}><section className="classroom-reader" aria-label={page.title || 'Homework reader'}>
    <PublishedBookContext.Provider value={page.sourceUrl ? book : null}><Tldraw shapeUtils={CLASSROOM_SHAPE_UTILS} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={readerComponents} forceMobile
      persistenceKey={`${readerKey}:${owner || 'local'}`}
      onMount={documentEditor => {
        ;(window as Window & { __tldraw_shape_utils__?: typeof CLASSROOM_SHAPE_UTILS }).__tldraw_shape_utils__ = CLASSROOM_SHAPE_UTILS
        setEditor(documentEditor)
        freshChapterEditor.current = null
        if (!media && !documentEditor.getShape(shapeId)) {
          if (chapter) freshChapterEditor.current = documentEditor
          documentEditor.createShape({ id: shapeId, type: 'html-page', x: 16, y: 16, isLocked: true,
            props: { w: page.width || 800, h: page.height || 1100, url: appendToken(documentUrl(page)) } } as unknown as TLShapePartial)
          const zoom = Math.max(0.1, Math.min(1, (documentEditor.getViewportScreenBounds().w - 220) / (page.width || 800)))
          documentEditor.setCamera({ x: 0, y: 0, z: zoom })
        } else if (!media) documentEditor.updateShape({ id: shapeId, type: 'html-page', props: { url: appendToken(documentUrl(page)) } } as unknown as TLShapePartial)
        return () => setEditor(null)
      }}>
      {page.sourceUrl && <Suspense><PublishedBookPanel page={page} shapeId={shapeId}
        onOpen={(file, anchor) => void openTocPage(file, anchor).catch(error => setMediaError(error.message))} /></Suspense>}
    </Tldraw></PublishedBookContext.Provider>
    {editor && !media && <ClassroomDeckNavigator editor={editor} shapeId={shapeId} anchor={page.anchor} documentKey={`${page.documentKey}/${page.file}`} />}
    {mediaError && <div className="classroom-message" role="alert">{mediaError}{media && <button type="button" onClick={() => retryMedia(value => value + 1)}>Retry document</button>}</div>}
    {media && !mediaReady && !mediaError && <div className="classroom-media-progress" role="status">{mediaProgress}</div>}
    {identity && mineRoom && <SyncedLayer roomId={mineRoom} documentEditor={editor} target={writeTarget === 'mine'} visible={mineVisible || writeTarget === 'mine'} onEditor={setMine} />}
    {commonActive && <SyncedLayer roomId={layerRoomId} documentEditor={editor} target={writeTarget === 'common'} onEditor={setCommon} />}
    {identity && classAccess && <div className="classroom-layer-controls"><BookLayersControl
      state={{ target: writeTarget, layers: [
        { id: 'common', label: 'Class', visible: commonActive, targetable: classAccess === 'write' },
        { id: 'mine', label: 'Mine', visible: mineVisible || writeTarget === 'mine', targetable: true },
      ] }}
      onVisibilityChange={(id, visible) => id === 'mine' ? setMineVisible(visible) : setCommonEnabled(visible)}
      onTargetChange={id => { if (id === 'mine') targetMine(); else if (classAccess === 'write') { setCommonEnabled(true); setTarget('common') } }}
    />
    </div>}
    {currentClassRoom?.error && <div className="classroom-message" role="alert">{currentClassRoom.error}</div>}
    {editor && !media && identity?.role === 'instructor' && assignment && status && mine && <ClassroomMarking editor={editor} pageShapeId={shapeId} page={page} assignment={assignment}
      submission={submission} status={status} onStudent={onStudent} onOpenSolution={onOpenSolution} />}
    {editor && identity && (!media || mediaReady) && <ClassroomLecture doc={page.documentKey} documentEditor={editor} mine={writeTarget === 'common' && common ? common : mine} mineRoom={writeTarget === 'common' && common ? layerRoomId : mineRoom} instructor={identity.role === 'instructor'} />}
    <StickyBar roomId={roomId} documentEditor={editor} targetEditor={writeTarget === 'mine' ? mine : common}
      targetRoomId={writeTarget === 'mine' ? mineRoom : layerRoomId} mineEditor={mine} mineRoomId={mineRoom} targetMine={targetMine} readerRole={identity?.role || null} />
  </section></ClassroomNavigation.Provider>
}
