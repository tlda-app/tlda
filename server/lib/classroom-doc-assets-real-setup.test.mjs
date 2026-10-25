import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { classroomSetupRecords, copyRenderedVariantProject } from '../../cli/lib/classroom-render.mjs'
import { retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { ClassroomStore } from './classroom-store.mjs'
import { classroomOutputAssetAccess } from './classroom-doc-assets.mjs'
import { collectHtmlArtifactPaths } from '../../cli/lib/html-artifact-files.mjs'

// Supply the JSON result of renderHomeworkVariants run on existing course
// content, then use the ordinary stager/retainer/linker. This deliberately does not claim full source-builder
// acceptance; neither its page index nor its asset tree is hand-assembled.
const renderResult = process.env.TLDA_CLASSROOM_TEST_RENDER_RESULT
test('real setup records and unmarked render artifacts gate the source figure', { skip: !renderResult, timeout: 180000 }, async () => {
  const rendered = JSON.parse(readFileSync(renderResult, 'utf8'))
  assert.ok(!/^homework\/[^/]+\.qmd$/i.test(rendered.homeworkPath), 'exercise the unpaired source path')
  const root = mkdtempSync(join(tmpdir(), 'tlda-real-setup-authz-'))
  const store = new ClassroomStore(join(root, 'classroom.db'))
  const outputRoot = join(root, 'source', 'output')
  try {
    const setup = classroomSetupRecords({ rendered, assignmentId: 'assignment', assignmentTitle: 'Source identity acceptance', dueAt: '2030-01-01',
      sourceDocKey: 'source', handoutDocKey: 'handout', solutionsDocKey: 'solutions' })
    store.upsertCourse({ id: 'course', title: 'Acceptance', preferredName: 'Instructor' })
    store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'student-token' })
    const instructor = store.registerInstructor({ courseId: 'course', displayName: 'Instructor', universityLogin: 'instructor', token: 'instructor-token' })
    store.upsertAssignment({ ...setup.assignment, courseId: 'course' })
    store.freezeTemplate('assignment', { ...setup.template, templateVersion: 'accepted-render' })
    assert.equal(store.getAssignment('assignment').bookPageFile, rendered.solutionOutput)
    assert.equal(store.getAssignment('assignment').templateSourceFile, rendered.homeworkPath)
    const staged = join(root, 'staged')
    copyRenderedVariantProject(join(rendered.outDir, '_book'), staged, rendered.solutionOutput, rendered.handoutOutput)
    try { retainArtifact({ project: 'source', root: rendered.homeworkPath, fromDir: staged, sourceRevision: 'accepted-course-render', storeRoot: root }) }
    finally { rmSync(staged, { recursive: true, force: true }) }
    linkBook({ project: 'source', declaredRoots: [rendered.homeworkPath], into: outputRoot, storeRoot: root, log: () => {} })
    const pages = JSON.parse(readFileSync(join(outputRoot, 'page-info.json'), 'utf8'))
    const master = pages.find(page => page.source?.file === rendered.homeworkPath && !page.variant)
    assert.ok(master, 'the real linker emitted an unmarked source master')
    assert.notEqual(setup.template.templateSourceFile, setup.assignment.bookPageFile, 'setup records source and output separately')
    const files = collectHtmlArtifactPaths(outputRoot, { mainFiles: [master.file], followHtmlLinks: false }).paths
    const figure = files.find(file => /\.(?:png|svg)$/i.test(file) && !file.includes('/site_libs/'))
    assert.ok(figure, 'use an actual rendered figure from the course page')
    const check = principal => classroomOutputAssetAccess({ store, name: 'source', principal, filePath: figure, outputRoot })
    const student = { role: 'student', studentId: 'student', courseId: 'course' }
    const teacher = { role: 'instructor', instructorId: instructor.id, courseId: 'course' }
    assert.equal((await check(null)).allowed, false)
    assert.equal((await check(student)).allowed, false)
    assert.equal((await check(teacher)).allowed, true)
    store.submit({ assignmentId: 'assignment', studentId: 'student', contentRef: 'acceptance-submission' })
    assert.equal((await check(student)).allowed, true)
  } finally {
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
