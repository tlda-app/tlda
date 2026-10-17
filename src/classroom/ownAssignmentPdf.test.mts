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
const { ownPdfInput, instructorPdfInput } = await import('./ownAssignmentPdf')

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
console.log('own and instructor PDF archive loaders: PASS')
