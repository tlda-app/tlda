import { zipSync, strToU8 } from 'fflate'

// The student's own download and the instructor's per-student download read one
// archive format. This pins what each loader asks the server for, and what each
// refuses: the student's loader must still refuse anything but their returned
// feedback, and the instructor's must refuse an archive for a different student
// or one that is not the instructor-scoped export.

Object.defineProperty(globalThis, 'window', { configurable: true, value: {
  location: { origin: 'https://reader.invalid', href: 'https://reader.invalid/app.html', search: '' },
  __TLDA_CONFIG__: {
    name: 'own-pdf-test', pages: 'store', basePath: '/', licenseKey: '',
    publicationUrl: 'https://reader.invalid/',
    database: { http: 'https://private-database.invalid', ws: 'wss://private-database.invalid' },
    store: { http: 'https://private-store.invalid', ws: 'wss://private-store.invalid' },
  },
} })
const { ownPdfInput, instructorPdfInput, onePerProblem, feedbackPageLabels, feedbackItemHeading, stickyItemHeading } = await import('./ownAssignmentPdf')

function check(condition: unknown, label: string) { if (!condition) throw new Error(label) }
async function refuses(run: () => Promise<unknown>, pattern: RegExp, label: string) {
  try { await run() } catch (error) { check(pattern.test((error as Error).message), `${label}: wrong message ${(error as Error).message}`); return }
  throw new Error(`${label}: it did not refuse`)
}

const ASSIGNMENT = 'hw1', STUDENT = 'qtm285:ada', REF = 'submission-hw1-qtm285:ada'
function archive(scope: string, overrides: Record<string, unknown> = {}) {
  const row = { assignmentId: ASSIGNMENT, studentId: STUDENT, contentRef: REF, feedbackDirectory: `${ASSIGNMENT}/${STUDENT}/_tlda-export`,
    issues: [], recordings: [], stickyRoots: [], pages: [], feedback: [{ id: 'n1', title: 'Note', text: 'Good', visibility: 'returned' }], ...overrides }
  return zipSync({ 'export.json': strToU8(JSON.stringify({ courseId: 'qtm285', scope, submissions: [row] })) })
}

const requests: { url: string; init: RequestInit }[] = []
let next: Uint8Array = archive('own work and returned feedback')
globalThis.fetch = (async (url: string, init: RequestInit) => {
  requests.push({ url: String(url), init })
  return new Response(new Blob([next as BlobPart]), { status: 200, headers: { 'content-type': 'application/zip' } })
}) as typeof fetch

// The student's own loader: its route, no student id on the URL, and only returned feedback.
next = archive('own work and returned feedback')
const own = await ownPdfInput(ASSIGNMENT, REF)
check(own.row.studentId === STUDENT, 'own loader returns the row')
check(requests.at(-1)!.url === `https://private-database.invalid/api/classroom/assignments/${ASSIGNMENT}/mine/export`, `own route: ${requests.at(-1)!.url}`)
next = archive('own work and returned feedback', { feedback: [{ id: 'n2', title: 'Draft', text: 'x', visibility: 'instructor-draft' }] })
await refuses(() => ownPdfInput(ASSIGNMENT, REF), /only returned feedback/, 'own loader and a draft')
next = archive('instructor (includes draft feedback)')
await refuses(() => ownPdfInput(ASSIGNMENT, REF), /not the single-assignment export/, 'own loader and an instructor archive')

// The instructor's loader: the per-student route, the instructor scope, drafts allowed.
next = archive('instructor (includes draft feedback)', { feedback: [
  { id: 'n1', title: 'Note', text: 'Good', visibility: 'returned' }, { id: 'n2', title: 'Draft', text: 'x', visibility: 'instructor-draft' }] })
const instructor = await instructorPdfInput(ASSIGNMENT, STUDENT, REF)
check(instructor.row.feedback.length === 2, 'instructor loader keeps the draft note')
const sent = requests.at(-1)!
check(sent.url === `https://private-database.invalid/api/classroom/assignments/${ASSIGNMENT}/students/${encodeURIComponent(STUDENT)}/export`, `instructor route: ${sent.url}`)
check(!(sent.init.headers as Record<string, string>)['x-tlda-student-token'], 'no student token is sent by the instructor loader when none is held')
check(sent.init.credentials === 'include', 'the instructor session cookie rides the private request')
next = archive('own work and returned feedback')
await refuses(() => instructorPdfInput(ASSIGNMENT, STUDENT, REF), /not the single-assignment export/, 'instructor loader and a student-scoped archive')
next = archive('instructor (includes draft feedback)')
await refuses(() => instructorPdfInput(ASSIGNMENT, 'qtm285:biko', REF), /submission changed/, 'instructor loader and another student\'s archive')
next = archive('instructor (includes draft feedback)', { issues: ['A page is missing.'] })
await refuses(() => instructorPdfInput(ASSIGNMENT, STUDENT, REF), /complete PDF cannot be produced: A page is missing/, 'instructor loader and an incomplete archive')

// One page per problem in an instructor's PDF. Return leaves two stickies for a returned problem in the
// archive: the marker's working sticky (meta.marks) and the copy in the student's layer (meta.thread).
const DIRECTORY = `${ASSIGNMENT}/${STUDENT}/_tlda-export`
function stickyArchive(scope: string, stickies: { shapeId: string; problemId: string; meta: Record<string, unknown> }[], overrides: Record<string, unknown> = {}) {
  const files: Record<string, Uint8Array> = {}
  const stickyRoots = stickies.map(({ shapeId, problemId, meta }, index) => {
    const recordingId = `rec-${index}`, shapePath = `${DIRECTORY}/stickies/${encodeURIComponent(shapeId)}.json`
    files[shapePath] = strToU8(JSON.stringify({ id: shapeId, type: 'av-sticky', props: { doc: 'solutions', recordingId, w: 300, h: 240 }, meta }))
    files[`${DIRECTORY}/recordings/${recordingId}.json`] = strToU8(JSON.stringify({ id: recordingId, room: 'room', duration_ms: 10, events: [] }))
    return { shapePath, shapeId, recordingId, documentKey: 'solutions', problemId }
  })
  const row = { assignmentId: ASSIGNMENT, studentId: STUDENT, contentRef: REF, feedbackDirectory: DIRECTORY, issues: [], stickyRoots, pages: [],
    recordings: stickyRoots.map(root => root.recordingId), feedback: [], ...overrides }
  files['export.json'] = strToU8(JSON.stringify({ courseId: 'qtm285', scope, submissions: [row] }))
  return zipSync(files)
}
const identity = (problemId: string) => ({ assignmentId: ASSIGNMENT, studentId: STUDENT, problemId })
const working = (id: string, problemId: string) => ({ shapeId: id, problemId, meta: { marks: identity(problemId) } })
const returned = (id: string, problemId: string) => ({ shapeId: id, problemId, meta: { thread: identity(problemId) } })
const shapeIds = (roots: { shapeId: string }[]) => roots.map(root => root.shapeId).sort()
const INSTRUCTOR = 'instructor (includes draft feedback)', OWN = 'own work and returned feedback'

// (a) A returned problem: the working sticky and the returned copy give ONE root, the copy.
next = stickyArchive(INSTRUCTOR, [working('shape:work-p1', 'p1'), returned('shape:sent-p1', 'p1')])
const a = await instructorPdfInput(ASSIGNMENT, STUDENT, REF)
check(JSON.stringify(shapeIds(a.roots)) === JSON.stringify(['shape:sent-p1']), `(a) a returned problem is drawn once, from its copy: ${shapeIds(a.roots)}`)
// (b) A draft-only problem: its one working sticky is kept.
next = stickyArchive(INSTRUCTOR, [working('shape:work-p2', 'p2')])
const b = await instructorPdfInput(ASSIGNMENT, STUDENT, REF)
check(JSON.stringify(shapeIds(b.roots)) === JSON.stringify(['shape:work-p2']), `(b) a draft-only problem keeps its draft: ${shapeIds(b.roots)}`)
// (c) A mix: each problem once, a returned one from its copy, a draft one from its draft.
next = stickyArchive(INSTRUCTOR, [working('shape:work-p1', 'p1'), returned('shape:sent-p1', 'p1'), working('shape:work-p2', 'p2'), working('shape:work-p3', 'p3'), returned('shape:sent-p3', 'p3')])
const c = await instructorPdfInput(ASSIGNMENT, STUDENT, REF)
check(JSON.stringify(shapeIds(c.roots)) === JSON.stringify(['shape:sent-p1', 'shape:sent-p3', 'shape:work-p2']), `(c) a mix draws each problem once: ${shapeIds(c.roots)}`)
check(new Set(c.roots.map(root => root.problemId)).size === c.roots.length, '(c) no problem appears twice')
check(c.row.stickyRoots.length === 5, '(c) the archive row itself still lists all five stickies')
// A problem returned more than once keeps every returned copy (the rule drops only the working sticky).
next = stickyArchive(INSTRUCTOR, [working('shape:work-p1', 'p1'), returned('shape:sent-p1a', 'p1'), returned('shape:sent-p1b', 'p1')])
const again = await instructorPdfInput(ASSIGNMENT, STUDENT, REF)
check(JSON.stringify(shapeIds(again.roots)) === JSON.stringify(['shape:sent-p1a', 'shape:sent-p1b']), `two returned copies are both kept: ${shapeIds(again.roots)}`)
// (d) The student's source is unchanged: it keeps every root it is given.
next = stickyArchive(OWN, [returned('shape:sent-p1', 'p1'), returned('shape:sent-p2', 'p2')])
const d = await ownPdfInput(ASSIGNMENT, REF)
check(JSON.stringify(shapeIds(d.roots)) === JSON.stringify(['shape:sent-p1', 'shape:sent-p2']), `(d) the student's roots are unchanged: ${shapeIds(d.roots)}`)
next = stickyArchive(OWN, [working('shape:work-p1', 'p1'), returned('shape:sent-p1', 'p1')])
const dBoth = await ownPdfInput(ASSIGNMENT, REF)
check(dBoth.roots.length === 2, `(d) the rule is not applied to the student source: ${shapeIds(dBoth.roots)}`)
// The pure rule, without an archive.
check(onePerProblem([]).length === 0, 'no roots, no roots')

// The label: an instructor's PDF may carry unreturned feedback.
check(a.allowDraftFeedback === true && d.allowDraftFeedback === false, 'each loader says whether drafts are allowed')
check(feedbackPageLabels(true).title === 'Feedback' && feedbackPageLabels(true).section === 'Text feedback', 'the instructor page is titled Feedback')
check(feedbackPageLabels(false).title === 'Returned feedback' && feedbackPageLabels(false).section === 'Returned text feedback' && feedbackPageLabels(false).document === 'Returned text feedback', 'the student page keeps Returned feedback')
check(feedbackItemHeading({ title: 'Note', visibility: 'instructor-draft' }, true) === 'Note (draft, not yet returned)', 'an unreturned note says so in the instructor PDF')
check(feedbackItemHeading({ title: 'Note', visibility: 'returned' }, true) === 'Note', 'a returned note is unlabelled in the instructor PDF')
check(feedbackItemHeading({ title: 'Note', visibility: 'returned' }, false) === 'Note', 'the student heading is just the title')
// A delivered student reply (a thread copy in the instructor's layer) is not what Return sent, so it
// must not hide the instructor's working sticky for the same problem; an older archive with no
// side keeps the rule that a thread copy stands in for the working sticky.
const rootOf = (side: 'instructor' | 'student' | undefined, meta: Record<string, unknown>) => ({ problemId: 'p1', side, shape: { meta } })
check(onePerProblem([rootOf('instructor', { marks: {} }), rootOf('instructor', { thread: {} })]).length === 2, 'a delivered reply does not hide the working sticky')
check(onePerProblem([rootOf('instructor', { marks: {} }), rootOf('student', { thread: {} })]).length === 1, 'a returned copy still stands in for the working sticky')
check(onePerProblem([rootOf(undefined, { marks: {} }), rootOf(undefined, { thread: {} })]).length === 1, 'an older archive keeps today\'s rule')

// A sticky's line in the feedback list depends on which layer it was read from.
const stickyOf = (side: 'instructor' | 'student' | undefined, meta: Record<string, unknown>) => ({ side, shape: { meta } })
check(stickyItemHeading(stickyOf('instructor', { marks: {} }), true) === 'Draft item, not yet returned,', 'an instructor draft is a draft item')
check(stickyItemHeading(stickyOf('student', { thread: {} }), true) === 'Returned item', 'returned feedback in the student layer is a returned item')
check(stickyItemHeading(stickyOf('student', { sendTo: {} }), true) === "Student's draft reply, not yet sent", "an unsent student reply is the student's draft")
check(stickyItemHeading(stickyOf('instructor', { thread: {} }), true) === 'Student reply', 'a delivered reply in the instructor layer is a student reply')
check(stickyItemHeading(stickyOf(undefined, { thread: {} }), true) === 'Feedback item' && stickyItemHeading(stickyOf(undefined, { marks: {} }), true) === 'Feedback item', 'an older archive without a side is never called returned or draft')
check(stickyItemHeading(stickyOf('student', { marks: {} }), true) === 'Feedback item', 'marks in the student layer carry no direction, so none is claimed')
check(stickyItemHeading(stickyOf('instructor', { marks: {} }), false) === 'Returned item' && stickyItemHeading(stickyOf(undefined, { thread: {} }), false) === 'Returned item', 'the student PDF calls every item returned')
console.log('own and instructor PDF archive loaders: PASS')
