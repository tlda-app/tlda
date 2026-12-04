import Database from 'better-sqlite3'
import crypto from 'crypto'
import os from 'os'
import path from 'path'
import fs from 'fs'

const DEFAULT_DB = process.env.TLDA_CLASSROOM_DB
  || (process.env.TLDA_FLEET_DB ? path.join(path.dirname(process.env.TLDA_FLEET_DB), 'classroom.db') : null)
  || path.join(os.homedir(), '.config', 'tlda', 'classroom.db')
const STATUSES = new Set(['ungraded', 'graded', 'returned'])
const STUDENT_LAYER_SCOPES = new Set(['student', 'common'])

export function hashEnrollmentToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex')
}

export class ClassroomStore {
  constructor(dbPath = DEFAULT_DB) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = FULL')
    this.#migrate()
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS courses (
        id TEXT PRIMARY KEY, title TEXT NOT NULL,
        preferred_name TEXT, pronouns TEXT
      );
      CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL, enrollment_token_hash TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 1
      );
      -- Instructors are identity rows with per-person tokens, mirroring
      -- students: a token resolves to a person, and membership in a course's
      -- instructors group is the relation that grants instructor access. The
      -- shared RW bearer never resolves to an instructor (see classroomPrincipal
      -- in routes/classroom.mjs). Additive only: no existing table is altered.
      CREATE TABLE IF NOT EXISTS instructors (
        id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL, preferred_name TEXT, pronouns TEXT,
        token_hash TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS student_device_credentials (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        transfer_code_hash TEXT UNIQUE NOT NULL,
        device_token_hash TEXT UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT
      );
      -- The instructor's one-time browser handoff, mirroring the student
      -- device transfer above: a short-lived single-use code minted by an
      -- instructor identity, consumed at first redemption or expiry. It names
      -- an INSTRUCTOR row, which the student table's foreign key cannot, so it
      -- is a separate table rather than a generalized column — the student
      -- transfer's shape, gating, and behaviour are unchanged. Only the code's
      -- hash is persisted. Redeeming mints a separate browser-session
      -- credential (see instructor_browser_sessions below): the long-lived
      -- per-person token the setup CLI holds keeps resolving, and the fresh
      -- session value rides back only as the HttpOnly cookie, so many browsers
      -- may each hold their own session beside the CLI.
      CREATE TABLE IF NOT EXISTS instructor_browser_handoffs (
        id TEXT PRIMARY KEY,
        instructor_id TEXT NOT NULL REFERENCES instructors(id) ON DELETE CASCADE,
        transfer_code_hash TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT
      );
      -- One row per redeemed browser: the session token's hash bound to the
      -- instructor it was minted for. Hash-only at rest, like every other
      -- classroom credential — the raw value exists only in the browser's
      -- HttpOnly cookie, never in a URL, body, or log. Survives beside the
      -- instructor's long-lived token (which keeps resolving) and beside every
      -- earlier session, so a second browser login disturbs nobody.
      CREATE TABLE IF NOT EXISTS instructor_browser_sessions (
        id TEXT PRIMARY KEY,
        instructor_id TEXT NOT NULL REFERENCES instructors(id) ON DELETE CASCADE,
        session_token_hash TEXT UNIQUE NOT NULL,
        handoff_id TEXT REFERENCES instructor_browser_handoffs(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        title TEXT NOT NULL, due_at TEXT NOT NULL, solutions_doc_key TEXT,
        solutions_version TEXT, template_doc_key TEXT, template_version TEXT,
        source_doc_key TEXT, handout_filter TEXT, solution_filter TEXT,
        book_page_file TEXT
      );
      CREATE TABLE IF NOT EXISTS submissions (
        assignment_id TEXT NOT NULL,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        content_ref TEXT NOT NULL, submitted_at TEXT NOT NULL,
        grading_status TEXT NOT NULL DEFAULT 'ungraded' CHECK (grading_status IN ('ungraded','graded','returned')),
        graded_at TEXT, returned_at TEXT,
        PRIMARY KEY (assignment_id, student_id)
      );
      CREATE TABLE IF NOT EXISTS feedback_marks (
        id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, student_id TEXT NOT NULL,
        title TEXT NOT NULL, text TEXT NOT NULL, attached INTEGER NOT NULL DEFAULT 1,
        visibility TEXT NOT NULL DEFAULT 'instructor-draft' CHECK (visibility IN ('instructor-draft','returned')),
        created_at TEXT NOT NULL, returned_at TEXT,
        FOREIGN KEY (assignment_id, student_id) REFERENCES submissions(assignment_id, student_id) ON DELETE CASCADE
      );
    `)
    const courseColumns = new Set(this.db.pragma('table_info(courses)').map(column => column.name))
    if (!courseColumns.has('preferred_name')) this.db.exec('ALTER TABLE courses ADD COLUMN preferred_name TEXT')
    if (!courseColumns.has('pronouns')) this.db.exec('ALTER TABLE courses ADD COLUMN pronouns TEXT')
    this.#requireCoursePreferredName()
    const assignmentColumns = new Set(this.db.pragma('table_info(assignments)').map(column => column.name))
    if (!assignmentColumns.has('template_doc_key')) this.db.exec('ALTER TABLE assignments ADD COLUMN template_doc_key TEXT')
    if (!assignmentColumns.has('source_doc_key')) this.db.exec('ALTER TABLE assignments ADD COLUMN source_doc_key TEXT')
    if (!assignmentColumns.has('handout_filter')) this.db.exec('ALTER TABLE assignments ADD COLUMN handout_filter TEXT')
    if (!assignmentColumns.has('solution_filter')) this.db.exec('ALTER TABLE assignments ADD COLUMN solution_filter TEXT')
    if (!assignmentColumns.has('book_page_file')) this.db.exec('ALTER TABLE assignments ADD COLUMN book_page_file TEXT')
    // The project a student is sent to. Recorded rather than derived: setup takes
    // --handout, --source and --project-prefix as independent documented flags, so
    // `<prefix>-handout` is a default and not a structural fact — `--handout Y`
    // makes the name unrecoverable from anything else the row holds. Deriving it
    // would silently address a project that need not exist. Its three siblings
    // (source, solutions, template) are stored for the same reason.
    if (!assignmentColumns.has('handout_doc_key')) this.db.exec('ALTER TABLE assignments ADD COLUMN handout_doc_key TEXT')
    // Which file in the frozen project is the template. classroomTemplateSource
    // could only ever read the project's mainFile, and the handout project's is
    // the rendered HTML -- so the only QMD it could reach was the master, which
    // carries no answer blocks at all. Naming the file is what lets the template
    // be the generated handout QMD, which is already committed in that project.
    if (!assignmentColumns.has('template_file')) this.db.exec('ALTER TABLE assignments ADD COLUMN template_file TEXT')
    // The generator reads the master, while template_file names its generated
    // student QMD. Freeze both paths so later mainFile edits cannot select a
    // different master from the same immutable build tree.
    if (!assignmentColumns.has('template_source_file')) this.db.exec('ALTER TABLE assignments ADD COLUMN template_source_file TEXT')
    for (const column of ['template_source_environment', 'template_archive_file', 'template_sha256', 'template_build_tree']) {
      if (!assignmentColumns.has(column)) this.db.exec(`ALTER TABLE assignments ADD COLUMN ${column} TEXT`)
    }
    // The answer ids a submission actually contains. Problem-by-problem marking
    // pairs one exercise across every student, so the join key has to survive
    // upload rather than being re-derived by reparsing each archive.
    const submissionColumns = new Set(this.db.pragma('table_info(submissions)').map(column => column.name))
    if (!submissionColumns.has('answer_ids')) this.db.exec('ALTER TABLE submissions ADD COLUMN answer_ids TEXT')
    // WHERE THIS SUBMISSION'S RENDERED PAGE IS, carried by the submission itself.
    //
    // A submission is a student's rendered work plus who and when. The marking
    // surface needs all three, and it had two: it took `contentRef` and asked
    // `/api/projects/<contentRef>` for `pageFiles[0]` -- a field only
    // `finalizeDocumentBuild` writes, only at the end of a successful build. So
    // showing an instructor one student's answer required a build to have run,
    // which required a box that builds, which `pic` is not: it is the sync and
    // serving box. Every submission that renders there was built on or before
    // 2026-10-02 and nothing has built since.
    //
    // The page path is a property of the submission, not a derivable fact about
    // a build. Stored here, rendering can happen anywhere -- the Mini, a
    // laptop, by hand -- and the surface that serves it stops caring whether a
    // build system was ever involved. Null means "ask the project", which is
    // exactly today's behaviour, so nothing that works now changes.
    if (!submissionColumns.has('page_path')) this.db.exec('ALTER TABLE submissions ADD COLUMN page_path TEXT')
    if (!submissionColumns.has('title')) this.db.exec('ALTER TABLE submissions ADD COLUMN title TEXT')
    if (!submissionColumns.has('archive_file')) this.db.exec('ALTER TABLE submissions ADD COLUMN archive_file TEXT')
    this.#removeAssignmentRegistrationRequirement()
    const studentColumns = new Set(this.db.pragma('table_info(students)').map(column => column.name))
    if (!studentColumns.has('preferred_name')) this.db.exec('ALTER TABLE students ADD COLUMN preferred_name TEXT')
    if (!studentColumns.has('pronouns')) this.db.exec('ALTER TABLE students ADD COLUMN pronouns TEXT')
    if (!studentColumns.has('university_login')) this.db.exec('ALTER TABLE students ADD COLUMN university_login TEXT')
    if (!studentColumns.has('layer_scope')) this.db.exec("ALTER TABLE students ADD COLUMN layer_scope TEXT NOT NULL DEFAULT 'student' CHECK (layer_scope IN ('student','common'))")
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_students_course_login ON students(course_id, university_login) WHERE university_login IS NOT NULL')
  }

  /**
   * Finish the migration that added `preferred_name`.
   *
   * `c6801c53e` added it with a bare `ALTER TABLE courses ADD COLUMN
   * preferred_name TEXT` — nullable, no backfill — on a field the app treats as
   * required, and then had `/me` answer 409 when it was missing. Every course
   * predating that commit was null forever, which is every real course on the
   * teaching box, and the 409 stopped the solution chapter's marking from
   * installing at all. The visible symptom was a toast about a name.
   *
   * Its sibling two lines down is how it should have been written the first
   * time: `layer_scope` went in as `NOT NULL DEFAULT 'student'`, so no row was
   * ever missing it. That is not available to a column that already exists, so
   * this backfills and rebuilds instead — the same end state, reached late.
   *
   * `Instructor` rather than the course title: the title is the name of a
   * course, and this field is displayed as the name of a person. A badge
   * reading "Logged in as Prediction, Inference, and Causality" would be a
   * worse answer than a generic one.
   *
   * Idempotent, and skipped entirely once the column is already NOT NULL, so
   * opening the database does not rewrite the table every time.
   *
   * FOREIGN KEYS GO OFF AROUND THE REBUILD, AND THAT IS NOT OPTIONAL.
   * `students` and `assignments` reference `courses(id)` ON DELETE CASCADE, and
   * the constructor turns foreign keys on. Dropping the old table with them
   * enforced deletes every student and every assignment of every course —
   * silently, as a cascade, in the migration that runs on open. This is
   * SQLite's documented rebuild procedure for exactly that reason. The pragma
   * is a no-op inside a transaction, so it is set outside one, and
   * `foreign_key_check` runs before the commit rather than trusting that.
   */
  #requireCoursePreferredName() {
    const column = this.db.pragma('table_info(courses)').find(candidate => candidate.name === 'preferred_name')
    if (!column || column.notnull) return
    this.db.pragma('foreign_keys = OFF')
    try {
      this.db.exec(`
        BEGIN;
        UPDATE courses SET preferred_name = 'Instructor'
          WHERE preferred_name IS NULL OR trim(preferred_name) = '';
        CREATE TABLE courses_rebuilt (
          id TEXT PRIMARY KEY, title TEXT NOT NULL,
          preferred_name TEXT NOT NULL, pronouns TEXT
        );
        INSERT INTO courses_rebuilt(id, title, preferred_name, pronouns)
          SELECT id, title, preferred_name, pronouns FROM courses;
        DROP TABLE courses;
        ALTER TABLE courses_rebuilt RENAME TO courses;
      `)
      const violations = this.db.pragma('foreign_key_check')
      if (violations.length > 0) {
        this.db.exec('ROLLBACK')
        throw new Error(`classroom store: rebuilding courses for a NOT NULL preferred_name left ${violations.length} foreign key violation(s); the database is unchanged. First: ${JSON.stringify(violations[0])}`)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.db.pragma('foreign_keys = ON')
    }
  }

  close() { this.db.close() }

  // Rebuild rather than disabling foreign keys for normal writes. Feedback's
  // composite reference and every existing submission value survive unchanged.
  #removeAssignmentRegistrationRequirement() {
    if (!this.db.pragma('foreign_key_list(submissions)').some(key => key.table === 'assignments')) return
    this.db.pragma('foreign_keys = OFF')
    try {
      this.db.transaction(() => {
        this.db.exec(`CREATE TABLE submissions_rebuilt (
          assignment_id TEXT NOT NULL,
          student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
          content_ref TEXT NOT NULL, submitted_at TEXT NOT NULL,
          grading_status TEXT NOT NULL DEFAULT 'ungraded' CHECK (grading_status IN ('ungraded','graded','returned')),
          graded_at TEXT, returned_at TEXT, answer_ids TEXT, page_path TEXT, title TEXT, archive_file TEXT,
          PRIMARY KEY (assignment_id, student_id)
        );
        INSERT INTO submissions_rebuilt SELECT assignment_id, student_id, content_ref, submitted_at,
          grading_status, graded_at, returned_at, answer_ids, page_path, title, archive_file FROM submissions;
        DROP TABLE submissions;
        ALTER TABLE submissions_rebuilt RENAME TO submissions;`)
        const violations = this.db.pragma('foreign_key_check')
        if (violations.length) throw new Error(`classroom store: submission migration refused; foreign key violation: ${JSON.stringify(violations[0])}`)
      })()
    } finally {
      this.db.pragma('foreign_keys = ON')
    }
  }

  upsertCourse({ id, title, preferredName, pronouns }) {
    const existing = this.getCourse(id)
    // A NEW COURSE MUST BE NAMED. AN EXISTING ONE KEEPS THE NAME IT HAS.
    //
    // Nothing forced the issue when the column went in nullable, which is how
    // four courses sat unnamed for three weeks while the solution chapter's
    // marking silently never installed. The schema refuses a null now, and this
    // refuses the call that would have wanted one — so an omission fails at the
    // caller that made it rather than as a missing feature weeks later.
    //
    // An update that names nobody carries no opinion about the name and leaves
    // the stored one alone. That is what lets a caller change a course's title
    // without having to know its instructor.
    const named = String(preferredName ?? '').trim()
    if (!existing && !named) {
      throw new Error(`classroom store: course "${id}" cannot be created without an instructor's preferred name — it is shown as the name of a person, and nothing else on the row can stand in for it.`)
    }
    const nextPreferredName = named || existing.preferred_name
    const nextPronouns = pronouns === undefined ? (existing?.pronouns || null) : (String(pronouns ?? '').trim() || null)
    this.db.prepare(`INSERT INTO courses(id,title,preferred_name,pronouns) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, preferred_name=excluded.preferred_name, pronouns=excluded.pronouns`)
      .run(id, title, nextPreferredName, nextPronouns)
    return this.getCourse(id)
  }

  getCourse(id) { return this.db.prepare('SELECT * FROM courses WHERE id=?').get(id) || null }

  /**
   * Whether there is a class on this box at all.
   *
   * The question "is there anything here to withhold", asked of the thing that
   * would know. Every server constructs a ClassroomStore whether or not anyone
   * ever put a course in it, so the store existing says nothing; a course in it
   * says everything.
   */
  hasAnyCourse() { return Boolean(this.db.prepare('SELECT 1 FROM courses LIMIT 1').get()) }

  upsertStudent({ id, courseId, displayName, preferredName, pronouns, enrollmentToken, active = true, layerScope = 'student' }) {
    if (!STUDENT_LAYER_SCOPES.has(layerScope)) throw new Error(`invalid student layer scope: ${layerScope}`)
    const existing = this.getStudent(id)
    const nextPreferredName = String(preferredName ?? displayName ?? '').trim()
    if (!nextPreferredName) throw new Error('preferred name is required')
    const nextPronouns = pronouns === undefined ? (existing?.pronouns || null) : (String(pronouns ?? '').trim() || null)
    const tokenHash = hashEnrollmentToken(enrollmentToken)
    this.db.prepare(`INSERT INTO students(id,course_id,display_name,preferred_name,pronouns,enrollment_token_hash,active,layer_scope) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id, display_name=excluded.display_name,
      preferred_name=excluded.preferred_name, pronouns=excluded.pronouns,
      enrollment_token_hash=excluded.enrollment_token_hash, active=excluded.active, layer_scope=excluded.layer_scope`)
      .run(id, courseId, nextPreferredName, nextPreferredName, nextPronouns, tokenHash, active ? 1 : 0, layerScope)
    return this.getStudent(id)
  }

  registerStudent({ courseId, preferredName, pronouns = null, universityLogin, enrollmentToken }) {
    const id = `${courseId}:${universityLogin}`
    const tokenHash = hashEnrollmentToken(enrollmentToken)
    this.db.prepare(`INSERT INTO students(id,course_id,display_name,preferred_name,pronouns,enrollment_token_hash,active,university_login)
      VALUES (?,?,?,?,?,?,1,?)`).run(id, courseId, preferredName, preferredName, pronouns || null, tokenHash, universityLogin)
    return this.getStudent(id)
  }

  getStudent(id) { return this.db.prepare('SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns, active, layer_scope AS layerScope FROM students WHERE id=?').get(id) || null }
  studentForToken(token) {
    if (!token) return null
    const tokenHash = hashEnrollmentToken(token)
    const primary = this.db.prepare(`SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns, layer_scope AS layerScope FROM students
      WHERE enrollment_token_hash=? AND active=1`).get(tokenHash)
    if (primary) return primary
    return this.db.prepare(`SELECT st.id, st.course_id AS courseId, COALESCE(st.preferred_name,st.display_name) AS displayName, st.preferred_name AS preferredName, st.pronouns, st.layer_scope AS layerScope
      FROM student_device_credentials dc JOIN students st ON st.id=dc.student_id
      WHERE dc.device_token_hash=? AND dc.redeemed_at IS NOT NULL AND st.active=1`).get(tokenHash) || null
  }
  listStudents(courseId) { return this.db.prepare('SELECT id, course_id AS courseId, display_name AS displayName, university_login AS universityLogin, layer_scope AS layerScope FROM students WHERE course_id=? AND active=1 ORDER BY display_name').all(courseId) }

  /**
   * A redeemed browser's own credential, bound to its instructor.
   *
   * Separate row, separate secret: the long-lived per-person token is never
   * touched, so the setup CLI and every earlier browser keep resolving. The
   * store holds only the session hash; the raw value exists solely in the
   * HttpOnly cookie the redeem sets. Used only inside the atomic
   * redeemInstructorBrowserHandoff transaction below — never on its own, so a
   * recorded session always names the handoff that created it.
   */
  createInstructorBrowserSession({ id = crypto.randomUUID(), instructorId, handoffId = null, sessionToken, createdAt = new Date().toISOString() }) {
    const instructor = this.getInstructor(instructorId)
    if (!instructor || instructor.active === 0) throw new Error('instructor not found')
    this.db.prepare(`INSERT INTO instructor_browser_sessions(id,instructor_id,session_token_hash,handoff_id,created_at)
      VALUES (?,?,?,?,?)`).run(id, instructorId, hashEnrollmentToken(sessionToken), handoffId, createdAt)
    return this.getInstructor(instructorId)
  }

  /**
   * Register one instructor for a course, minting their per-person token.
   *
   * Mirrors `registerStudent` deliberately: id `<course>:<login>`, token
   * hashed at rest and returned once to the caller. The caller that mints the
   * FIRST instructor for a course is the setup CLI over the RW bearer — the
   * bootstrap path, and the only place the bearer authorises anything
   * classroom. Every instructor after that is minted by an instructor identity.
   */
  registerInstructor({ courseId, displayName, preferredName = null, pronouns = null, universityLogin, token }) {
    const id = `${courseId}:${universityLogin}`
    const tokenHash = hashEnrollmentToken(token)
    this.db.prepare(`INSERT INTO instructors(id,course_id,display_name,preferred_name,pronouns,token_hash,active)
      VALUES (?,?,?,?,?,?,1)`).run(id, courseId, displayName, preferredName || displayName, pronouns || null, tokenHash)
    return this.getInstructor(id)
  }

  /**
   * Replace an instructor's per-person token: the named one-time recovery for
   * a lost token. Browser sessions are rows of their own and survive this;
   * anything still presenting the old token stops resolving.
   */
  rotateInstructorToken({ instructorId, token }) {
    if (!token) throw new Error('instructor token is required')
    const result = this.db.prepare('UPDATE instructors SET token_hash=? WHERE id=? AND active=1').run(hashEnrollmentToken(token), instructorId)
    if (!result.changes) throw new Error('instructor not found in course')
    return this.getInstructor(instructorId)
  }

  getInstructor(id) { return this.db.prepare('SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns, active FROM instructors WHERE id=?').get(id) || null }

  instructorForToken(token) {
    if (!token) return null
    const tokenHash = hashEnrollmentToken(token)
    const primary = this.db.prepare(`SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName, preferred_name AS preferredName, pronouns
      FROM instructors WHERE token_hash=? AND active=1`).get(tokenHash)
    if (primary) return primary
    // A redeemed browser's session, bound to its instructor: same shape as the
    // student device-token fallback above. Revoked sessions and inactive
    // instructors resolve to nobody.
    return this.db.prepare(`SELECT st.id, st.course_id AS courseId, COALESCE(st.preferred_name,st.display_name) AS displayName, st.preferred_name AS preferredName, st.pronouns
      FROM instructor_browser_sessions bs JOIN instructors st ON st.id=bs.instructor_id
      WHERE bs.session_token_hash=? AND bs.revoked_at IS NULL AND st.active=1`).get(tokenHash) || null
  }

  instructorForBrowserSession(token, { now = new Date().toISOString(), maxAgeMs = 30 * 86400 * 1000 } = {}) {
    if (!token) return null
    const cutoff = new Date(Date.parse(now) - maxAgeMs).toISOString()
    return this.db.prepare(`SELECT st.id, st.course_id AS courseId, COALESCE(st.preferred_name,st.display_name) AS displayName,
      st.preferred_name AS preferredName, st.pronouns FROM instructor_browser_sessions bs JOIN instructors st ON st.id=bs.instructor_id
      WHERE bs.session_token_hash=? AND bs.revoked_at IS NULL AND bs.created_at>? AND st.active=1`)
      .get(hashEnrollmentToken(token), cutoff) || null
  }

  listInstructors(courseId) { return this.db.prepare('SELECT id, course_id AS courseId, COALESCE(preferred_name,display_name) AS displayName FROM instructors WHERE course_id=? AND active=1 ORDER BY display_name').all(courseId) }

  /**
   * Is this principal a member of a course's instructors group?
   *
   * The group IS the relation: membership is read off the instructors table,
   * never off a role string on the request and never off a bearer level. A
   * principal that carries no instructor id is not a member — there is no
   * second way in.
   */
  isInstructorOf(principal, courseId) {
    if (principal?.role !== 'instructor' || !principal.instructorId || !courseId) return false
    if (principal.courseId && principal.courseId !== courseId) return false
    const row = this.getInstructor(principal.instructorId)
    return Boolean(row && row.active !== 0 && row.courseId === courseId)
  }

  createDeviceTransfer({ id = crypto.randomUUID(), studentId, courseId, transferCode, createdAt = new Date().toISOString(), expiresAt }) {
    const student = this.getStudent(studentId)
    if (!student || !student.active || student.courseId !== courseId) throw new Error('student not found in course')
    this.db.prepare(`INSERT INTO student_device_credentials(id,student_id,transfer_code_hash,created_at,expires_at)
      VALUES (?,?,?,?,?)`).run(id, studentId, hashEnrollmentToken(transferCode), createdAt, expiresAt)
    return { id, studentId, courseId, createdAt, expiresAt }
  }

  /**
   * Mint a one-time browser handoff for an instructor of this course.
   *
   * The caller proves instructor identity by presenting the instructor's own
   * per-person token; the code proves nothing until it is redeemed once. Only
   * the code's hash is persisted — the token is verified at mint time and then
   * dropped, never stored beside the handoff. Short-lived by the caller's
   * expiry; consumed (marked redeemed) at first use. The instructor's
   * long-lived token is never touched: the setup CLI keeps the value it
   * minted with through the same-run gated calls and after, and the fresh
   * session value rides back only as the HttpOnly cookie.
   */
  createInstructorBrowserHandoff({ id = crypto.randomUUID(), instructorId, courseId, transferCode, instructorToken, createdAt = new Date().toISOString(), expiresAt }) {
    const instructor = this.getInstructor(instructorId)
    if (!instructor || instructor.active === 0 || instructor.courseId !== courseId) throw new Error('instructor not found in course')
    if (!instructorToken) throw new Error('instructor token is required')
    const presented = this.instructorForToken(instructorToken)
    if (!presented || presented.id !== instructorId) throw new Error('instructor token does not match instructor')
    this.db.prepare(`INSERT INTO instructor_browser_handoffs(id,instructor_id,transfer_code_hash,created_at,expires_at)
      VALUES (?,?,?,?,?)`).run(id, instructorId, hashEnrollmentToken(transferCode), createdAt, expiresAt)
    return { id, instructorId, courseId, createdAt, expiresAt }
  }

  /**
   * Consume a handoff code, minting the redeeming browser its own session.
   *
   * The session insert and the handoff consume happen inside ONE transaction:
   * the row is marked redeemed only beside the session row that names it, so
   * a replayed code meets `used` rather than a second identity, and a failed
   * insert rolls the consume back with it — the code stays redeemable and no
   * session exists. Validation failures return a status; an insert failure
   * THROWS, and the caller must surface that without setting any cookie.
   * Returns no token value: the raw session value lives only in the caller's
   * hands (they generated it) and then in the browser's HttpOnly cookie.
   */
  redeemInstructorBrowserHandoff({ courseId, transferCode, sessionToken, embeddedSessionToken = null, now = new Date().toISOString() }) {
    if (!sessionToken) throw new Error('session token is required')
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT dc.id,dc.instructor_id AS instructorId,dc.expires_at AS expiresAt,dc.redeemed_at AS redeemedAt,
        st.course_id AS courseId,st.active
        FROM instructor_browser_handoffs dc JOIN instructors st ON st.id=dc.instructor_id
        WHERE dc.transfer_code_hash=?`).get(hashEnrollmentToken(transferCode))
      if (!row || row.courseId !== courseId || !row.active) return { status: 'invalid' }
      if (row.redeemedAt) return { status: 'used' }
      if (new Date(row.expiresAt).getTime() <= new Date(now).getTime()) return { status: 'expired' }
      // Plain prepares, not nested transactions: both writes below commit or
      // roll back together with the consume. createInstructorBrowserSession
      // throws on a collision, which aborts this transaction whole.
      this.createInstructorBrowserSession({ instructorId: row.instructorId, handoffId: row.id, sessionToken, createdAt: now })
      if (embeddedSessionToken) this.createInstructorBrowserSession({ instructorId: row.instructorId, handoffId: row.id, sessionToken: embeddedSessionToken, createdAt: now })
      const result = this.db.prepare(`UPDATE instructor_browser_handoffs
        SET redeemed_at=? WHERE id=? AND redeemed_at IS NULL`)
        .run(now, row.id)
      if (!result.changes) return { status: 'used' }
      return { status: 'redeemed', instructor: this.getInstructor(row.instructorId) }
    })()
  }

  redeemDeviceTransfer({ courseId, transferCode, enrollmentToken, now = new Date().toISOString() }) {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT dc.id,dc.student_id AS studentId,dc.expires_at AS expiresAt,dc.redeemed_at AS redeemedAt,
        st.course_id AS courseId,st.active
        FROM student_device_credentials dc JOIN students st ON st.id=dc.student_id
        WHERE dc.transfer_code_hash=?`).get(hashEnrollmentToken(transferCode))
      if (!row || row.courseId !== courseId || !row.active) return { status: 'invalid' }
      if (row.redeemedAt) return { status: 'used' }
      if (new Date(row.expiresAt).getTime() <= new Date(now).getTime()) return { status: 'expired' }
      const result = this.db.prepare(`UPDATE student_device_credentials
        SET device_token_hash=?,redeemed_at=? WHERE id=? AND redeemed_at IS NULL`)
        .run(hashEnrollmentToken(enrollmentToken), now, row.id)
      if (!result.changes) return { status: 'used' }
      return { status: 'redeemed', student: this.getStudent(row.studentId) }
    })()
  }

  upsertAssignment({ id, courseId, title, dueAt, solutionsDocKey = null, solutionsVersion = null, templateDocKey = null, templateVersion = null, sourceDocKey = null, handoutDocKey = null, handoutFilter = null, solutionFilter = null, bookPageFile = null }) {
    this.db.prepare(`INSERT INTO assignments(id,course_id,title,due_at,solutions_doc_key,solutions_version,template_doc_key,template_version,source_doc_key,handout_doc_key,handout_filter,solution_filter,book_page_file)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id,title=excluded.title,due_at=excluded.due_at,
      solutions_doc_key=excluded.solutions_doc_key,solutions_version=excluded.solutions_version,
      template_doc_key=COALESCE(assignments.template_doc_key,excluded.template_doc_key),
      template_version=COALESCE(assignments.template_version,excluded.template_version),
      source_doc_key=excluded.source_doc_key,handout_doc_key=excluded.handout_doc_key,
      handout_filter=excluded.handout_filter,solution_filter=excluded.solution_filter,
      book_page_file=COALESCE(excluded.book_page_file,assignments.book_page_file)`)
      .run(id, courseId, title, dueAt, solutionsDocKey, solutionsVersion, templateDocKey, templateVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter, bookPageFile)
    return this.getAssignment(id)
  }
  getAssignment(id) { return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
    solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
    source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
    book_page_file AS bookPageFile FROM assignments WHERE id=?`).get(id) || null }
  listAssignments(courseId) { return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
    solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
    source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
    book_page_file AS bookPageFile FROM assignments WHERE course_id=? ORDER BY due_at`).all(courseId) }

  // Received metadata is a view of submitted work, never an assignment row or
  // authority to enroll somebody, publish solutions, or set a deadline.
  workAssignment(id, courseId, { studentId = null } = {}) {
    const assignment = this.getAssignment(id)
    if (assignment?.courseId === courseId) return assignment
    const received = this.db.prepare(`SELECT s.assignment_id AS id, COALESCE(s.title,s.assignment_id) AS title
      FROM submissions s JOIN students st ON st.id=s.student_id
      WHERE s.assignment_id=? AND st.course_id=? AND (? IS NULL OR s.student_id=?)
      ORDER BY s.submitted_at DESC LIMIT 1`).get(id, courseId, studentId, studentId)
    return received ? { ...received, courseId, dueAt: null } : null
  }

  listWorkAssignments(courseId, { studentId = null } = {}) {
    const registered = this.listAssignments(courseId)
    const ids = this.db.prepare(`SELECT DISTINCT s.assignment_id AS id FROM submissions s
      JOIN students st ON st.id=s.student_id WHERE st.course_id=? AND (? IS NULL OR s.student_id=?)
      ORDER BY s.assignment_id`).all(courseId, studentId, studentId)
    const held = new Set(registered.map(item => item.id))
    return [...registered, ...ids.filter(item => !held.has(item.id)).map(item => this.workAssignment(item.id, courseId, { studentId }))]
  }
  /**
   * The assignments for which this document carries the worked answers.
   *
   * Two documents do: the solutions render, and the SOURCE — the master the
   * whole set is generated from, whose solution blocks are exactly what the
   * handout has blanked. Only the solutions render was matched here, so the
   * master answered `{restricted: false, allowed: true}` to anybody, and the
   * class link pointed straight at it. The gate was on one of the two documents
   * that hold the answers.
   *
   * Named for what it asks rather than for one of its two answers: a source doc
   * is not a solutions doc, and calling this `assignmentsForSolutionsDoc` while
   * it matched both is how one word comes to mean two things.
   */
  assignmentsForSolutionBearingDoc(docKey) {
    if (!docKey) return []
    return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
      solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
      source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
      book_page_file AS bookPageFile
      FROM assignments WHERE solutions_doc_key=? OR source_doc_key=? ORDER BY due_at`).all(docKey, docKey)
  }

  assignmentsForHandoutDoc(docKey) {
    if (!docKey) return []
    return this.db.prepare('SELECT id,course_id AS courseId,template_file AS templateFile FROM assignments WHERE handout_doc_key=?').all(docKey)
  }

  /**
   * The assignment a book page IS, if it is one.
   *
   * Setup records the rendered page on its assignment, so a chapter of the book
   * and a piece of homework are the same thing named two ways. Asked of the
   * record rather than parsed out of the path, because a page is homework
   * because an assignment says so and for no other reason.
   */
  assignmentForBookPage(bookPageFile, courseId) {
    if (!bookPageFile || !courseId) return null
    return this.db.prepare(`SELECT id,course_id AS courseId,title,due_at AS dueAt,solutions_doc_key AS solutionsDocKey,
      solutions_version AS solutionsVersion,template_doc_key AS templateDocKey,template_version AS templateVersion,template_file AS templateFile,template_source_file AS templateSourceFile,
    template_source_environment AS templateSourceEnvironment,template_archive_file AS templateArchiveFile,template_sha256 AS templateSha256,template_build_tree AS templateBuildTree,
      source_doc_key AS sourceDocKey,handout_doc_key AS handoutDocKey,handout_filter AS handoutFilter,solution_filter AS solutionFilter,
      book_page_file AS bookPageFile
      FROM assignments WHERE book_page_file=? AND course_id=?`).get(bookPageFile, courseId) || null
  }

  /**
   * May this reader see the solutions for ONE assignment?
   *
   * The whole rule, in one place: an instructor may; a student may once they
   * have handed that assignment in; nobody else may. Anyone with no role at all
   * — which is what the static site and a logged-out reader look like here —
   * falls through the student branch and is refused, so the default is withheld
   * rather than shown.
   *
   * Named so the serving path can ask it about the one assignment a requested
   * page belongs to. `solutionDocumentAccess` answers the same question over a
   * SET of assignments — for a document that several may bear — and now asks
   * this per member rather than restating the rule.
   *
   * `forStudent` in `routes/classroom.mjs` decides the same thing for the
   * assignment API and is deliberately left alone: it does not compare courses,
   * and folding it in here would tighten that endpoint as a side effect of a
   * serving change.
   */
  maySeeSolutionsFor(assignment, principal) {
    if (!assignment) return false
    if (this.isInstructorOf(principal, assignment.courseId)) return true
    if (principal?.role !== 'student') return false
    if (assignment.courseId !== principal.courseId) return false
    return Boolean(this.getSubmission(assignment.id, principal.studentId))
  }

  solutionDocumentAccess(docKey, principal) {
    const assignments = this.assignmentsForSolutionBearingDoc(docKey)
    if (assignments.length === 0) return { restricted: false, allowed: true, assignments }
    // An instructor of ANY bearing assignment may read: the document carries
    // answers for each, and membership in one is enough.
    if (principal?.role !== 'student') {
      const member = assignments.some(assignment => this.isInstructorOf(principal, assignment.courseId))
      return { restricted: true, allowed: member, assignments }
    }
    const allowed = assignments.some(assignment => this.maySeeSolutionsFor(assignment, principal))
    return { restricted: true, allowed, assignments }
  }

  /**
   * Whose handed-in work this document is, or null when it is not a submission.
   *
   * Read off `content_ref` — the string the submit path wrote, and the same one
   * the document is served under. Deliberately not parsed out of the name: it is
   * `submission-<assignment>-<student>`, both halves may contain a `-`, and no
   * parse can recover the split.
   */
  submissionDocumentOwner(docKey) {
    if (!docKey) return null
    return this.db.prepare(`SELECT s.assignment_id AS assignmentId,s.student_id AS studentId,st.course_id AS courseId,
      s.grading_status AS gradingStatus,s.page_path AS pagePath,s.title,s.archive_file IS NOT NULL AS received
      FROM submissions s JOIN students st ON st.id=s.student_id WHERE s.content_ref=?`).get(docKey) || null
  }

  /**
   * Whether a caller may read one classroom document — solutions or submission.
   *
   * One answer, because `/docs` and `/api/projects/:name` each have a single
   * place to ask. Solutions open once you have handed something in; a submission
   * is the student's own and opens to nobody else in the class.
   *
   * Skip, on what needs gating at all: "we just need to make sure acces to
   * student jnfo is token gated." `classroomRoomAccess` in
   * `shared/classroom-rooms.mjs` applies that to the sync rooms and refuses one
   * student a look at another's layer. A handed-in assignment is the same
   * student information over HTTP — measured on the live course box, the shared
   * read token every classmate holds returned another student's rendered
   * homework and the photograph attached to it.
   */
  documentAccess(docKey, principal) {
    const submission = this.submissionDocumentOwner(docKey)
    // A source project can carry both public chapters and gated solution
    // variants. Project-level access cannot distinguish them: gating the
    // project makes the whole book, including its front door, unreadable.
    // Solution variants are gated by their requested output file in the docs
    // serving path; this project-level check protects student submissions.
    if (!submission) return { restricted: false, allowed: true }
    return { restricted: true, allowed: this.mayReadStudentWork(principal, submission), submission }
  }

  /**
   * Whether a caller may read one student's work for one assignment.
   *
   * The rule already existed as `canReadStudent` in `routes/classroom.mjs`,
   * deciding it for the submission ROW. The document, the index, the history and
   * the sync room now ask the same question, so it lives here and that function
   * calls it — one encoding, rather than a second one that drifts.
   *
   * A classmate reaches it only where the roster already says so: the owner's
   * `layerScope` is `common`, which is an explicit opt-in and never the default.
   * Narrowing that to owner-and-instructor would have been a product change
   * smuggled in under a privacy fix.
   */
  mayReadStudentWork(principal, { studentId, courseId }) {
    if (this.isInstructorOf(principal, courseId)) return true
    if (principal?.role !== 'student') return false
    if (principal.studentId === studentId) return true
    const owner = this.getStudent(studentId)
    return owner?.active === 1
      && owner.courseId === principal.courseId
      && courseId === principal.courseId
      && owner.layerScope === 'common'
  }

  freezeTemplate(assignmentId, { templateDocKey, templateVersion, templateFile = null, templateSourceFile = null,
    templateSourceEnvironment = null, templateArchiveFile = null, templateSha256 = null, templateBuildTree = null }) {
    if (!templateDocKey || !templateVersion) throw new Error('templateDocKey and templateVersion are required')
    const assignment = this.getAssignment(assignmentId)
    if (!assignment) throw new Error('assignment not found')
    if (assignment.templateDocKey || assignment.templateVersion) {
      if (assignment.templateDocKey === templateDocKey && assignment.templateVersion === templateVersion
        && assignment.templateFile === templateFile && assignment.templateSourceFile === templateSourceFile
        && assignment.templateSourceEnvironment === templateSourceEnvironment && assignment.templateArchiveFile === templateArchiveFile
        && assignment.templateSha256 === templateSha256 && assignment.templateBuildTree === templateBuildTree) return assignment
      throw new Error('assignment template is already frozen')
    }
    this.db.prepare('UPDATE assignments SET template_doc_key=?,template_version=?,template_file=?,template_source_file=?,template_source_environment=?,template_archive_file=?,template_sha256=?,template_build_tree=? WHERE id=?')
      .run(templateDocKey, templateVersion, templateFile, templateSourceFile, templateSourceEnvironment, templateArchiveFile, templateSha256, templateBuildTree, assignmentId)
    return this.getAssignment(assignmentId)
  }

  submit({ assignmentId, studentId, contentRef, answerIds = null, pagePath = null, title = null, archiveFile = null, submittedAt = new Date().toISOString() }) {
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO submissions(assignment_id,student_id,content_ref,submitted_at,grading_status,answer_ids,page_path,title,archive_file)
        VALUES (?,?,?,?, 'ungraded', ?, ?, ?, ?) ON CONFLICT(assignment_id,student_id) DO UPDATE SET
        content_ref=excluded.content_ref, submitted_at=excluded.submitted_at, grading_status='ungraded', graded_at=NULL, returned_at=NULL,
        answer_ids=excluded.answer_ids, page_path=excluded.page_path,title=excluded.title,archive_file=excluded.archive_file`)
        .run(assignmentId, studentId, contentRef, submittedAt, answerIds ? JSON.stringify(answerIds) : null, pagePath ?? null, title, archiveFile)
      // Deliberately without drafts. Submitting is student-callable and its
      // return value goes straight back to them, so asking for his unreturned
      // marks here handed them over in the response body — and re-uploading is
      // not an edge case, the student guide tells them they may do it as often
      // as they like before the deadline.
      //
      // Nothing needs them: the caller has just created a submission and there
      // is nothing of his to show yet. Removing the flag from the path is
      // stronger than getting each route that touches it right.
      return this.getSubmission(assignmentId, studentId)
    })()
  }

  /**
   * The assignment seen the way he marks it: one row per exercise, and for each
   * exercise every student's answer to it, in roster order.
   *
   * A student who did not answer a problem still appears, because "nobody
   * attempted question 4" is the thing worth seeing, and a list that silently
   * omits them hides it.
   */
  problems(assignmentId, courseId = this.getAssignment(assignmentId)?.courseId) {
    const assignment = this.workAssignment(assignmentId, courseId)
    if (!assignment) return null
    // Driven by the roster, not by the submissions table. Selecting from
    // submissions drops anyone who handed in nothing, so the class silently
    // shrinks: the flick-through reads "1 of 1" while the roster holds two, and
    // the student who submitted nothing is the one most worth arriving at.
    const rows = this.db.prepare(`SELECT st.id AS studentId, st.display_name AS displayName, st.layer_scope AS layerScope,
      s.content_ref AS contentRef, s.grading_status AS gradingStatus, s.answer_ids AS answerIds, s.page_path AS pagePath
      FROM students st LEFT JOIN submissions s
        ON s.student_id = st.id AND s.assignment_id = ?
      WHERE st.course_id = ? AND st.active = 1
      ORDER BY st.display_name`).all(assignmentId, assignment.courseId)

    const parsed = rows.map(row => ({ ...row, answerIds: row.answerIds ? JSON.parse(row.answerIds) : [] }))
    // Order follows first appearance in a submission, which is the template's
    // order — every student's copy came from the same handout.
    const problemIds = []
    for (const row of parsed) for (const id of row.answerIds) if (!problemIds.includes(id)) problemIds.push(id)

    return {
      assignment,
      problems: problemIds.map(problemId => ({
        problemId,
        answers: parsed.map(row => ({
          studentId: row.studentId,
          displayName: row.displayName,
          layerScope: row.layerScope,
          contentRef: row.contentRef,
          // Where their rendered page is, when the submission carries its own.
          // Null means "ask the project", which is the only behaviour that ever
          // existed — the marking surface falls back to `pageFiles[0]`.
          pagePath: row.pagePath ?? null,
          // Same word the gradebook uses, so the two surfaces do not describe
          // the same student differently.
          gradingStatus: row.gradingStatus ?? 'not-submitted',
          // The anchor into that student's rendered page. Anchoring beats
          // slicing their HTML apart: the id is a contract the template sets,
          // the surrounding markup is Quarto's business.
          anchor: row.answerIds.includes(problemId) ? problemId : null,
        })),
      })),
    }
  }

  addFeedback({ id = crypto.randomUUID(), assignmentId, studentId, title, text, attached = true, createdAt = new Date().toISOString() }) {
    this.db.prepare(`INSERT INTO feedback_marks(id,assignment_id,student_id,title,text,attached,visibility,created_at)
      VALUES (?,?,?,?,?,?, 'instructor-draft',?)`).run(id, assignmentId, studentId, title, text, attached ? 1 : 0, createdAt)
    return id
  }

  setStatus(assignmentId, studentId, status, now = new Date().toISOString()) {
    if (!STATUSES.has(status)) throw new Error(`invalid grading status: ${status}`)
    const result = this.db.prepare(`UPDATE submissions SET grading_status=?, graded_at=CASE WHEN ? IN ('graded','returned') THEN COALESCE(graded_at,?) ELSE graded_at END,
      returned_at=CASE WHEN ?='returned' THEN ? ELSE returned_at END WHERE assignment_id=? AND student_id=?`)
      .run(status, status, now, status, now, assignmentId, studentId)
    if (!result.changes) throw new Error('submission not found')
    return this.getSubmission(assignmentId, studentId, { includeDrafts: true })
  }

  returnFeedback(assignmentId, studentId, now = new Date().toISOString()) {
    return this.db.transaction(() => {
      this.db.prepare(`UPDATE feedback_marks SET visibility='returned', returned_at=?
        WHERE assignment_id=? AND student_id=? AND attached=1 AND visibility='instructor-draft'`).run(now, assignmentId, studentId)
      return this.setStatus(assignmentId, studentId, 'returned', now)
    })()
  }

  getSubmission(assignmentId, studentId, { includeDrafts = false } = {}) {
    const row = this.db.prepare(`SELECT assignment_id AS assignmentId,student_id AS studentId,content_ref AS contentRef,
      submitted_at AS submittedAt,grading_status AS gradingStatus,graded_at AS gradedAt,returned_at AS returnedAt,
      answer_ids AS answerIds,page_path AS pagePath,title,archive_file AS archiveFile,archive_file IS NOT NULL AS received
      FROM submissions WHERE assignment_id=? AND student_id=?`).get(assignmentId, studentId)
    if (!row) return null
    const marks = this.db.prepare(`SELECT id,title,text,attached,visibility,created_at AS createdAt,returned_at AS returnedAt
      FROM feedback_marks WHERE assignment_id=? AND student_id=? ${includeDrafts ? '' : "AND visibility='returned'"} ORDER BY created_at`)
      .all(assignmentId, studentId).map(mark => ({ ...mark, attached: !!mark.attached }))
    return { ...row, received: !!row.received, answerIds: row.answerIds ? JSON.parse(row.answerIds) : [], feedback: marks }
  }

  submissionArtifact(contentRef) {
    return this.db.prepare('SELECT archive_file AS archiveFile,page_path AS pagePath,title FROM submissions WHERE content_ref=? AND archive_file IS NOT NULL').get(contentRef) ?? null
  }

  // `studentId` narrows the same query to one person rather than being a second
  // one. Everything below — cells, states, counts — is then computed by the code
  // that computes it for the whole class, so a student's view of their own
  // status cannot drift from what the instructor is looking at.
  status(courseId, { studentId = null } = {}) {
    const students = this.listStudents(courseId).filter(student => studentId === null || student.id === studentId)
    const assignments = this.listWorkAssignments(courseId, { studentId })
    const lookup = this.db.prepare(`SELECT assignment_id AS assignmentId,student_id AS studentId,content_ref AS contentRef,
      submitted_at AS submittedAt,grading_status AS gradingStatus,page_path AS pagePath,archive_file IS NOT NULL AS received FROM submissions
      WHERE student_id IN (SELECT id FROM students WHERE course_id=?)`).all(courseId)
    const byKey = new Map(lookup.map(row => [`${row.assignmentId}\0${row.studentId}`, row]))
    const rows = students.map(student => ({
      ...student,
      assignments: assignments.map(assignment => {
        const submission = byKey.get(`${assignment.id}\0${student.id}`)
        return submission ? { assignmentId: assignment.id, state: submission.gradingStatus, ...submission, received: !!submission.received } : { assignmentId: assignment.id, state: 'not-submitted' }
      }),
    }))
    const cells = rows.flatMap(row => row.assignments)
    return { course: this.getCourse(courseId), assignments, rows, counts: {
      missing: cells.filter(x => x.state === 'not-submitted').length,
      ungraded: cells.filter(x => x.state === 'ungraded').length,
      graded: cells.filter(x => x.state === 'graded').length,
      returned: cells.filter(x => x.state === 'returned').length,
    } }
  }
}
