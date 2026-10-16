import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const gradebook = readFileSync(new URL('../src/classroom/GradebookWorkspace.tsx', import.meta.url), 'utf8')
const toc = readFileSync(new URL('../src/panels/TocTab.tsx', import.meta.url), 'utf8')
const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')

// These assertions read the SOURCE TEXT. That catches a line being changed or
// dropped and proves nothing about what the link does when clicked — the route
// it builds is checked in the app, not here.

test('the gradebook opens the homework page, not a mode and not a student', () => {
  // "It's just supposed to look like the ordinary solution chapter — it is the
  // solution chapter — and it's not a mode." The link once sent him to
  // `?workspace=classroom-problems`, which is that mode.
  // The code, not the word: the comment above the fix names the mode it removed,
  // and a bare /classroom-problems/ matches that comment and fails on the fix.
  assert.doesNotMatch(gradebook, /next\.set\('workspace', 'classroom-problems'\)/)
  // And it names the homework, never the student: "THERE IS SUPPOSED TO BE A
  // URL FOR A SINGLE HW WHERE I HAVE THE ABILITY TO MARK." The student is
  // picked on the page, exercise by exercise.
  assert.doesNotMatch(gradebook, /markingStudent/)
  assert.doesNotMatch(gradebook, /next\.set\('student', studentId\)/)
  assert.match(gradebook, /markingHomeworkHref\(window\.location\.href, assignment, courseId, publicationBase, publication.pages\)/)
  assert.doesNotMatch(gradebook, /next\.set\('doc', contentRef\)/)
})

test('no standalone grading link pairs a submission with a comparison document', () => {
  // This used to assert the `compareDoc` pair branch in App.tsx. That branch
  // built the submission-as-project view and is deleted with the route; a
  // stray `compareDoc` param means nothing now.
  assert.doesNotMatch(app, /get\('compareDoc'\)/)
})

test('gradebook files emailed work through the existing instructor upload and returns its student link', () => {
  assert.match(gradebook, /classroomApi\.uploadForStudent\(assignmentId, studentId, file\)/)
  assert.match(gradebook, /classroomApi\.createRepairLink\(courseId, studentId, undefined, assignmentId\)/)
  assert.match(gradebook, /File emailed work/)
})

test('the book homework occurrence links returned students to their own work', () => {
  assert.match(toc, /homeworkByPage\.get\(h\.targetFile\)/)
  assert.match(toc, /homework\?\.returned/)
  assert.match(toc, /workspace=classroom-work&assignment=/)
})
