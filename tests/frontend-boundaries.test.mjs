import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { SHARED_CONTROL_FILES, controlBoundaryViolations, checkSharedControlBoundary } from '../bin/frontend-boundary-guard.mjs'
import { composerMicAppearance } from '../src/composerMicAppearance.ts'

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')

test('the extraction has an explicit, enforced shared-control boundary', () => {
  assert.equal(SHARED_CONTROL_FILES.length, 7)
  assert.deepEqual(checkSharedControlBoundary(), [])
  for (const statement of [
    "import { classroomApi } from '../classroom/api'",
    "export { classroomApi } from '../classroom/api'",
    "const api = import('../classroom/api')",
    "const api = require('../classroom/api')",
    "type Identity = import('../classroom/api').ClassroomIdentity",
    "const course = new URLSearchParams(location.search).get('course')",
    "import { IS_CLASSROOM } from '../documentControlRoute'",
    "import { ApplicationDocumentEditor } from '../ApplicationDocumentEditor'",
    "import { WorkspaceIdentitySettings } from '../workspace/WorkspaceIdentitySettings'",
    "import { ClassroomPlaybackPill } from '../pills/ClassroomPlaybackPill'",
    "import { ClassroomDocViewPlayback } from '../overlays/ClassroomDocViewPlayback'",
  ]) assert.ok(controlBoundaryViolations('src/panels/TocTab.tsx', statement).length, statement)
  assert.deepEqual(controlBoundaryViolations('src/SvgDocument.tsx', "import { BookLayersSlot } from './classroom/BookLayersSlot'"), [])
  assert.ok(controlBoundaryViolations('src/panels/PrefsTab.tsx', "import { BookLayersSlot } from '../classroom/BookLayersSlot'").length)
})

test('route controls retain the independent course, transport and app-route predicates', () => {
  const source = read('src/documentControlRoute.ts').replace(/^import .*\n/gm, '').replaceAll('export const', 'const')
  for (const classroom of [false, true]) for (const pagesFrom of ['files', 'store']) for (const mode of ['app', 'static', undefined]) {
    const result = vm.runInNewContext(`${source}\n;({ IS_CLASSROOM, IS_APP_DOCUMENT_ROUTE, USES_DOCUMENT_ROUTE_CONTROLS })`, {
      isClassroomSurface: () => classroom,
      PAGES_FROM: pagesFrom,
      presentationRoute: () => mode ? { mode } : null,
      window: { location: { pathname: '/' } },
    })
    assert.equal(result.IS_CLASSROOM, classroom)
    assert.equal(result.IS_APP_DOCUMENT_ROUTE, mode === 'app')
    assert.equal(result.USES_DOCUMENT_ROUTE_CONTROLS, classroom || pagesFrom === 'files')
  }
  const adapter = read('src/ApplicationDocumentEditor.tsx')
  assert.match(adapter, /projectTab=\{query => isClassroomSurface\(\) \? null : <ProjectTab/)
  assert.match(adapter, /identityContent=\{\(\) => isClassroomSurface\(\) \? <ClassroomIdentitySettings \/> : <WorkspaceIdentitySettings \/>\}/)
  assert.match(adapter, /accountAdditions=\{<ClassroomDeviceTransferSettings \/>\}/)
  assert.match(adapter, /routeScoped=\{IS_APP_DOCUMENT_ROUTE\}/)
})

test('TOC requests and identity settings retain their panel lifetimes', () => {
  const panel = read('src/DocumentPanel.tsx')
  assert.match(panel, /tab === 'document' && documentTab\(query\)/)
  assert.match(panel, /tab === 'prefs' && prefsTab\(query\)/)
  const prefs = read('src/panels/PrefsTab.tsx')
  assert.match(prefs, /\{open && \(/)
  assert.match(prefs, /<IdentitySectionBody[^>]+identityContent=\{identityContent\}[^>]+accountAdditions=\{accountAdditions\}/)
  const toc = read('src/classroom/ClassroomTocTab.tsx')
  assert.match(toc, /const tocProjectName = doc\?\.projectName/)
  assert.match(toc, /if \(!courseId \|\| studentWorkAssignment\) return/)
  assert.match(toc, /if \(cancelled\) return/)
  assert.match(toc, /setHomeworkPages\(EMPTY_HOMEWORK\)/)
  assert.match(toc, /window.removeEventListener\(CLASSROOM_SESSION_READY, refresh\)/)
  assert.match(toc, /\[tocProjectName, publicationEnabled, publication\.pages, studentWorkAssignment\]/)
})

test('editor slots preserve document remounts and marking states', () => {
  const editor = read('src/SvgDocument.tsx')
  assert.match(editor, /InFrontOfTheCanvas: \(\) => chrome/)
  assert.match(editor, /<CanvasControlsSlot \/>/)
  assert.match(editor, /\[document, projectName\]/)
  assert.match(editor, /CanvasControlsContext.Provider value=\{controls.canvas\}/)
  assert.match(editor, /document.format === 'slides' \|\| routedAppPage\?\.meta\?\.spatialWorldDocument/)
  const adapter = read('src/ApplicationDocumentEditor.tsx')
  assert.match(adapter, /useMarkedExerciseHtmlAlignment\(editorRef, document, editorMounted\)/)
  assert.match(adapter, /useSolutionChapterMarking\(document, editorMounted\)/)
  assert.match(adapter, /<MarkingSticky pairs=\{activeMarkingPairs\} editor=\{editor\} context=\{markingContext\} \/>/)
  assert.match(adapter, /markingWaiting && <div role="status">/)
  assert.equal(ts.createSourceFile('adapter.tsx', adapter, ts.ScriptTarget.Latest, true).parseDiagnostics.length, 0)
})

test('generic composer microphone appearance preserves off and on states', () => {
  assert.deepEqual(composerMicAppearance(false), { slashed: true, ariaPressed: false, label: 'Start dictation' })
  assert.deepEqual(composerMicAppearance(true), { slashed: false, ariaPressed: true, label: 'Stop dictation' })
})
