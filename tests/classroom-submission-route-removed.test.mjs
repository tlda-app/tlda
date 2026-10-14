import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Skip, 2026-10-06, grading tonight: "the grading interface is meant to just
// be the fucking solution"; "can we just not have... the wrong path, the
// wrong page? The thing that confuses agents... that makes agents send me to
// a fucking page I don't wanna be on."
//
// The wrong path was `?project=<submissionRef>`: a submission opened as a
// document, reading the build record — so a failed build showed a
// build-failure screen where the student's page should have been, and the
// gradebook-cell proof burned half an hour on it. It is removed, not
// redirected: the `?project=` route refuses submission refs, the compareDoc
// marking-canvas pair builder is gone from both document loaders, the
// full-homework comparison workspace is gone, and the gradebook cell into
// the solution chapter pane is the only submission entry left.

// The component imports its stylesheet the way the bundler expects. Node has
// no loader for that, so stand one in: the tests are about the rendered DOM,
// not the styling, and without this the import fails before any assertion runs.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

const { isSubmissionRef } = await import('../src/classroom/submissionRoute.ts')

test('submission refs are recognised by the prefix the submit path writes', async () => {
  // server/routes/classroom.mjs builds contentRef as
  // `submission-${assignmentId}-${studentId}`; both halves may contain `-`
  // and the student half is often `<course>:<login>`.
  assert.equal(isSubmissionRef('submission-hw1-ada'), true)
  assert.equal(isSubmissionRef('submission-week1-homework-qtm285:skipper'), true)
  assert.equal(isSubmissionRef('submission-my-assignment-my-student'), true)
})

test('ordinary projects are not submission refs', async () => {
  assert.equal(isSubmissionRef('qtm285-course'), false)
  assert.equal(isSubmissionRef('chapter-random-variables-and-moments'), false)
  assert.equal(isSubmissionRef('my-submission-notes'), false)
  assert.equal(isSubmissionRef('submission'), false)
  assert.equal(isSubmissionRef('Submission-hw1-ada'), false)
  assert.equal(isSubmissionRef(''), false)
})

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const bookViewer = readFileSync(new URL('../src/BookViewer.tsx', import.meta.url), 'utf8')
const alignment = readFileSync(new URL('../src/classroom/useMarkedExerciseHtmlAlignment.ts', import.meta.url), 'utf8')

test('the document route refuses a submission ref before reading any build record', () => {
  // These assertions read the SOURCE TEXT. They pin the wiring — the refusal
  // predicate above is what decides — and the real-browser check in the task
  // proves what the URL does when opened.
  const refusal = app.indexOf('isSubmissionRef(projectName)')
  assert.ok(refusal !== -1, 'loadDocument consults the submission-ref predicate')
  const firstBuildRead = app.indexOf('fetchDocConfig(projectName')
  assert.ok(firstBuildRead !== -1, 'loadDocument still reads the build record for documents')
  assert.ok(refusal < firstBuildRead, 'the refusal runs before the first build-record read')
  assert.match(app, /submissions no longer open as documents/)
})

test('no document loader pairs a submission with a comparison document', () => {
  assert.doesNotMatch(app, /get\('compareDoc'\)/)
  assert.doesNotMatch(bookViewer, /get\('compareDoc'\)/)
  assert.doesNotMatch(alignment, /'compare'/)
})

const COURSE = 'qtm285'
const FULL = {
  id: 'hw-full',
  courseId: COURSE,
  title: 'Full homework',
  dueAt: '2026-09-15T04:00:00.000Z',
  solutionsDocKey: 'sol-doc-full',
  bookPageFile: 'homework/hw-full-solutions.html',
}
const FALLBACK = {
  id: 'hw-fallback',
  courseId: COURSE,
  title: 'Fallback homework',
  dueAt: '2026-09-15T04:00:00.000Z',
  solutionsDocKey: 'sol-doc-fallback',
}

function statusPayload() {
  return {
    course: { id: COURSE, title: 'QTM 285' },
    assignments: [FULL, FALLBACK],
    rows: [
      {
        id: 'ada', displayName: 'Ada Lovelace', universityLogin: 'alovelace', layerScope: 'student',
        assignments: [
          { assignmentId: FULL.id, state: 'ungraded', studentId: 'ada', contentRef: 'submission-hw-full-ada', submittedAt: '2026-10-01T20:00:00Z' },
          { assignmentId: FALLBACK.id, state: 'not-submitted', studentId: 'ada' },
        ],
      },
      {
        id: 'bo', displayName: 'Boole Junior', layerScope: 'student',
        assignments: [
          { assignmentId: FULL.id, state: 'not-submitted', studentId: 'bo' },
          { assignmentId: FALLBACK.id, state: 'ungraded', studentId: 'bo', contentRef: 'submission-hw-fallback-bo', submittedAt: '2026-10-02T20:00:00Z' },
        ],
      },
    ],
    counts: {},
    viewer: { role: 'instructor' },
  }
}

async function renderGradebook() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', {
    url: `https://example.invalid/?workspace=classroom-gradebook&course=${COURSE}`,
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input) => {
      const url = String(input)
      if (url.includes('/api/classroom/')) {
        return new Response(JSON.stringify(statusPayload()), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {} } })
  const react = await import('react')
  const { act, createElement } = react
  Object.assign(globalThis, { React: react })
  const { createRoot } = await import('react-dom/client')
  const { GradebookWorkspace } = await import('../src/classroom/GradebookWorkspace.tsx')
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { root.render(createElement(GradebookWorkspace)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { document: dom.window.document, cleanup: () => { root.unmount(); dom.window.close() } }
}

test('every gradebook submission entry opens the solution chapter, never the submission as a project', async () => {
  const { document, cleanup } = await renderGradebook()
  try {
    const anchors = [...document.querySelectorAll('a[href]')]
    assert.ok(anchors.length > 0, 'the gradebook renders entry links')
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href')
      assert.doesNotMatch(href, /submission-/, `no entry addresses a submission as a project: ${href}`)
      assert.doesNotMatch(href, /compareDoc/, `no entry carries the deleted canvas param: ${href}`)
      assert.doesNotMatch(href, /classroom-comparison/, `no entry opens the rejected full-homework comparison: ${href}`)
      assert.doesNotMatch(href, /markingCourse/, `no entry carries the deleted canvas param: ${href}`)
      assert.doesNotMatch(href, /markingAssignment/, `no entry carries the deleted canvas param: ${href}`)
    }
    // The assignment with a book page opens that page, and names no student:
    // the student is picked on the page. "THERE IS SUPPOSED TO BE A URL FOR A
    // SINGLE HW WHERE I HAVE THE ABILITY TO MARK."
    const full = anchors.find(anchor => anchor.textContent.includes('Open submitted work')
      && anchor.closest('tr').textContent.includes('Full homework'))
    assert.ok(full, 'the submitted assignment has an entry link')
    assert.match(full.getAttribute('href'), new RegExp(`^/docs/${FULL.solutionsDocKey}/`))
    assert.match(full.getAttribute('href'), /[?&]marking=1/)
    assert.doesNotMatch(full.getAttribute('href'), /markingStudent|student=/)
    // Without a book page there is nowhere to mark, and the cell says so
    // instead of linking somewhere else.
    const fallbackRow = [...document.querySelectorAll('tr')].find(row => row.textContent.includes('Fallback homework'))
    assert.ok(fallbackRow, 'the fallback assignment is listed')
    assert.equal(fallbackRow.querySelector('a[href]'), null, 'an assignment with no homework page linked somewhere')
    assert.ok(fallbackRow.querySelector('[title*="no homework page"]'), 'the cell does not say why there is no link')
  } finally {
    cleanup()
  }
})
