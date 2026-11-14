import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertNoSolutionLeak,
  hasSolutionMarkup,
  isHomeworkHandoutPage,
  isSolutionPage,
  mayReadUnregisteredSolutions,
  solutionGateFailsClosed,
} from './solution-pages.mjs'

const LEAKED = '<div class="callout callout-style-simple callout-solution no-icon callout-titled"><p>answer</p></div>'
const HEADER = '<div class="callout-header solution-header">Solution</div>'
// The injected reader bridge names the class as a selector; that is not a solution block.
const BRIDGE = '<script>document.querySelectorAll(\'.callout-solution\').forEach(x => x)</script><p>Exercise 1</p>'

test('a handout with a solution block is refused; a clean handout and a bridge selector are not', () => {
  assert.throws(() => assertNoSolutionLeak(`<main>${LEAKED}</main>`, 'homework/hw.handout.qmd'), /homework\/hw\.handout\.qmd: the homework handout contains a solution block/)
  assert.throws(() => assertNoSolutionLeak(HEADER, 'homework/hw.html'), /solution block/)
  assert.doesNotThrow(() => assertNoSolutionLeak('<main><div class="callout-exercise">Do it</div></main>', 'homework/hw.html'))
  assert.doesNotThrow(() => assertNoSolutionLeak(BRIDGE, 'homework/hw.html'))
  assert.equal(hasSolutionMarkup(BRIDGE), false)
})

test('only homework and exam handouts are held to the marker check; chapters show solutions on purpose', () => {
  for (const file of ['homework/hw.html', 'app/book/homework/hw.html', 'static/book/exams/midterm.html', '_book/homework/hw.html']) {
    assert.equal(isHomeworkHandoutPage(file), true, file)
  }
  for (const file of ['chapters/chapter-standard-deviation.html', 'homework/hw-solutions.html', 'homework/hw.solutions.html',
    'homework/homework-setup.html', 'app/book/homework/homework-setup.html', 'homework/hw_files/figure/a.png']) {
    assert.equal(isHomeworkHandoutPage(file), false, file)
  }
})

test('a solution page answers by variant, source, name, or -- for a handout -- its markup', () => {
  assert.equal(isSolutionPage({ file: 'x.html', page: { variant: 'solutions' } }), true)
  assert.equal(isSolutionPage({ file: 'x.html', page: { source: { file: 'homework/hw.solutions.qmd' } } }), true)
  assert.equal(isSolutionPage({ file: 'homework/hw-solutions.html' }), true)
  assert.equal(isSolutionPage({ file: 'history/shadow-abc1234/quarto/homework/hw.solutions.html' }), true)
  assert.equal(isSolutionPage({ file: 'homework/hw.html', html: LEAKED }), true)
  // Counterfactuals: a clean handout, a chapter with its solutions, a handout not yet read.
  assert.equal(isSolutionPage({ file: 'homework/hw.html', html: '<p>Exercise</p>' }), false)
  assert.equal(isSolutionPage({ file: 'chapters/ch.html', html: LEAKED }), false)
  assert.equal(isSolutionPage({ file: 'homework/hw.html' }), false)
})

test('the gate fails closed on a classroom server and for students, and only an instructor reads past it', () => {
  const classroom = { hasAnyCourse: () => true, isInstructorOf: (p, c) => p?.instructorId === 'prof' && c === 'qtm285' }
  const authoring = { hasAnyCourse: () => false, isInstructorOf: () => false }
  assert.equal(solutionGateFailsClosed({ store: classroom, principal: null }), true)
  assert.equal(solutionGateFailsClosed({ store: authoring, principal: { role: 'student' } }), true)
  assert.equal(solutionGateFailsClosed({ store: authoring, principal: null }), false)
  assert.equal(mayReadUnregisteredSolutions({ store: classroom, principal: { role: 'instructor', instructorId: 'prof', courseId: 'qtm285' } }), true)
  assert.equal(mayReadUnregisteredSolutions({ store: classroom, principal: { role: 'instructor', instructorId: 'other', courseId: 'qtm285' } }), false)
  assert.equal(mayReadUnregisteredSolutions({ store: classroom, principal: { role: 'student', courseId: 'qtm285' } }), false)
  assert.equal(mayReadUnregisteredSolutions({ store: classroom, principal: null }), false)
})
