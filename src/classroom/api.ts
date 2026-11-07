import { ACTIVE_CONFIG, DATABASE_HTTP } from '../activeConfig'
import { privateCredentials } from './privateTransport'
import { readClassroomToken } from './classroomToken'

export type GradingStatus = 'ungraded' | 'graded' | 'returned'
export interface Assignment {
  solutionsLocked?: boolean
 id: string; courseId: string; title: string; dueAt: string | null; solutionsDocKey?: string; solutionsVersion?: string; templateDocKey?: string; templateVersion?: string; sourceDocKey?: string; handoutDocKey?: string; bookPageFile?: string; submission?: Submission | null }
export interface StatusCell { assignmentId: string; state: 'not-submitted' | GradingStatus; studentId?: string; contentRef?: string; submittedAt?: string; gradingStatus?: GradingStatus; buildStatus?: string; buildAt?: string | null; pagePath?: string | null; received?: boolean }
export type StudentLayerScope = 'student' | 'common'
export interface StatusRow { id: string; displayName: string; universityLogin?: string; layerScope: StudentLayerScope; assignments: StatusCell[] }
// One shape for both sides of the asymmetry: an instructor's `rows` are the
// whole class, a student's are their own single row. The server narrows it —
// the page does not filter, and there is nothing here it could filter with.
export interface CourseStatus { course: { id: string; title: string }; assignments: Assignment[]; rows: StatusRow[]; counts: Record<string, number>; viewer?: { role: 'instructor' | 'student' } }
export interface FeedbackMark { id: string; title: string; text: string; attached: boolean; visibility: 'instructor-draft' | 'returned' }
export interface ProblemAnswer { studentId: string; displayName: string; layerScope: StudentLayerScope; contentRef: string; gradingStatus: GradingStatus; anchor: string | null; pagePath: string | null }
export interface ProblemsView { assignment: Assignment; problems: { problemId: string; answers: ProblemAnswer[] }[] }
export interface Submission { assignmentId: string; studentId: string; contentRef: string; submittedAt: string; gradingStatus: GradingStatus; feedback: FeedbackMark[]; answerIds?: string[]; pagePath: string | null }
export interface RegisteredStudent { student: { id: string; courseId: string; displayName: string; preferredName?: string; pronouns?: string | null; layerScope: StudentLayerScope }; enrollmentToken: string }
export interface DeviceTransfer { transferUrl: string; qrSvg: string; expiresAt: string }
export interface ClassRoomAccess { roomId: string; access: 'read' | 'write' }
export interface InstructorHandoff { handoffUrl: string; expiresAt: string }
export interface RepairLink { student: { id: string; displayName: string }; repairUrl: string; qrSvg: string; expiresAt: string }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const classroomToken = readClassroomToken()
  const response = await fetch(`${DATABASE_HTTP}/api/classroom${path}`, {
    // The classroom identity may ride as the HttpOnly cookie — the
    // instructor's after the handoff redeem — and a bare fetch sends neither
    // the header nor the cookie. The URL names DATABASE_HTTP, so the cookie
    // travels only while the page is served from that origin. From a static
    // host the request is cross-origin and carries the student token header
    // only; the instructor cookie needs credentialed CORS (a named origin and
    // Allow-Credentials on the server), which is not built.
    credentials: privateCredentials(`${DATABASE_HTTP}/api/classroom${path}`),
    ...init,
    headers: {
      ...(classroomToken ? { 'x-tlda-student-token': classroomToken } : {}),
      ...(init?.headers || {}),
    },
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    // An archive refusal carries its reasons as `problems` — the declaring
    // document, the missing file, that nothing was accepted. The summary
    // alone ("This archive cannot be marked yet.") hides exactly what the
    // student has to fix, so the server's own strings ride along. Every
    // other failure keeps its single current message.
    const problems = Array.isArray(body.problems)
      ? body.problems.filter((problem: unknown) => typeof problem === 'string')
      : []
    // The status rides along so a caller can tell "no classroom sign-in" (401)
    // from a failure; the message alone cannot say which.
    throw Object.assign(new Error([body.error || `HTTP ${response.status}`, ...problems].join(' ')), { status: response.status })
  }
  return response.json()
}

export type ClassroomIdentity =
  // `displayName` is the name the student registered under. Optional because a
  // principal resolver is free not to carry one, and a badge with no name says
  // nothing rather than saying "undefined".
  | { role: 'student'; studentId: string; courseId: string; displayName?: string; preferredName: string; pronouns?: string | null }
  // `preferredName` is null for a course that has none recorded. It is a display
  // string and nothing else in the instructor path reads it, so its absence must
  // not cost the caller their identity — the badge already shows no badge rather
  // than an empty name.
  | { role: 'instructor'; instructorId: string; courseId: string; preferredName: string | null; pronouns?: string | null }

export const classroomApi = {
  classRoom: (documentKey: string) => request<ClassRoomAccess>(`/documents/${encodeURIComponent(documentKey)}/class-room`),
  // Who the caller is, from their token. The book surface needs this before it
  // can open the student's own annotation room, and there is no assignment in
  // hand there to ask through.
  me: () => {
    const course = new URLSearchParams(window.location.search).get('course')
    return request<ClassroomIdentity>(`/me${course ? `?course=${encodeURIComponent(course)}` : ''}`)
  },
  register: (courseId: string, body: { preferredName: string; pronouns?: string; universityLogin: string }) => request<RegisteredStudent>(`/courses/${encodeURIComponent(courseId)}/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
  createDeviceTransfer: (courseId: string, returnPath: string) => request<DeviceTransfer>(`/courses/${encodeURIComponent(courseId)}/device-transfer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnPath }),
  }),
  redeemDeviceTransfer: (courseId: string, transferCode: string) => request<RegisteredStudent>(`/courses/${encodeURIComponent(courseId)}/device-transfer/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ transferCode }),
  }),
  // A sign-in link an already-signed-in instructor opens on another device.
  // The caller's identity rides the existing request carriers (the HttpOnly
  // browser-session cookie after a first handoff); the response carries only
  // the opaque single-use handoff URL, never a token value.
  createInstructorHandoff: (courseId: string, assignmentId: string, location?: string) => request<InstructorHandoff>(`/courses/${encodeURIComponent(courseId)}/instructor-handoff`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assignment: assignmentId, ...(ACTIVE_CONFIG.publicationUrl ? { reader: ACTIVE_CONFIG.publicationUrl } : {}), ...(location ? { location } : {}) }),
  }),
  // A link the instructor sends to a student who cannot get back in on their own.
  // It resolves to that student's existing row, so it repairs rather than enrols.
  // `project` is where redeeming it lands them; the page supplies it because the
  // instructor's URL does not carry one and without it the app opens the picker.
  createRepairLink: (courseId: string, studentId: string, project?: string, assignmentId?: string) => request<RepairLink>(`/courses/${encodeURIComponent(courseId)}/students/${encodeURIComponent(studentId)}/repair-link`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project, assignmentId }),
  }),
  status: (courseId: string) => request<CourseStatus>(`/courses/${encodeURIComponent(courseId)}/status`),
  // The course's assignments, which both a student and an instructor may read.
  // It is the only place that says which documents of a course are homework, so
  // it is what the table of contents asks to mark them. A reader with no
  // classroom credential gets 401 and no marks.
  assignments: (courseId: string) => request<{ assignments: Assignment[] }>(`/courses/${encodeURIComponent(courseId)}/assignments`),
  problems: (assignmentId: string) => request<ProblemsView>(`/assignments/${encodeURIComponent(assignmentId)}/problems`),
  // The student's own work. Their identity comes from their token, so this
  // takes no student id and cannot be aimed at anyone else.
  mySubmission: (assignmentId: string) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/mine`),
  uploadMine: (assignmentId: string, archive: File) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/mine/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: archive,
  }),
  uploadForStudent: (assignmentId: string, studentId: string, archive: File) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: archive,
  }),
  assignment: (id: string) => request<Assignment>(`/assignments/${encodeURIComponent(id)}`),
  submission: (assignmentId: string, studentId: string) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}`),
  feedback: (assignmentId: string, studentId: string, body: { title: string; text: string; attached?: boolean }) => request<{ id: string }>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  grade: (assignmentId: string, studentId: string) => request<Submission>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/grade`, { method: 'POST' }),
  /**
   * Return a marking sticky: the server copies it and its recording into the
   * student's own layer on the chapter, and marks the submission returned.
   * `sticky` is the shape record as it stands in the marker's layer.
   */
  returnSticky: (assignmentId: string, studentId: string, body: { problemId: string; bookRoomId: string; sticky: unknown }) => request<Submission & { returnedSticky: { roomId: string; shapeId: string; recordingId: string } }>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/return-sticky`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
  /**
   * Send a reply sticky back: the student whose answer the thread is about
   * sends it to the instructor, into that instructor's own layer.
   */
  replySticky: (assignmentId: string, studentId: string, body: { problemId: string; bookRoomId: string; instructorId: string; sticky: unknown }) => request<{ sentSticky: { roomId: string; shapeId: string; recordingId: string } }>(`/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/reply-sticky`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
}
