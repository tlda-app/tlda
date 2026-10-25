import assert from 'node:assert/strict'
import test from 'node:test'
import { classroomSetupRecords } from './classroom-render.mjs'

test('setup keeps its existing assignment and frozen-template wire records byte-identical', () => {
  const fields = classroomSetupRecords({
    rendered: { solutionOutput: 'descriptive-solution.html', handoutSource: 'homework/handouts/descriptive/descriptive.qmd', homeworkPath: 'homework/descriptive.qmd' },
    assignmentId: 'descriptive', assignmentTitle: 'Descriptive statistics', dueAt: '2030-01-01',
    solutionsDocKey: 'course-solutions', solutionsVersion: 'accepted', sourceDocKey: 'course-source', handoutDocKey: 'course-handout',
    handoutFilter: 'bin/make-handout.py', solutionFilter: 'solution-callout.lua',
  })
  assert.equal(JSON.stringify(fields.assignment), '{"id":"descriptive","title":"Descriptive statistics","dueAt":"2030-01-01","solutionsDocKey":"course-solutions","solutionsVersion":"accepted","sourceDocKey":"course-source","handoutDocKey":"course-handout","bookPageFile":"descriptive-solution.html","handoutFilter":"bin/make-handout.py","solutionFilter":"solution-callout.lua"}')
  assert.equal(JSON.stringify(fields.template), '{"templateDocKey":"course-source","templateFile":"homework/handouts/descriptive/descriptive.qmd","templateSourceFile":"homework/descriptive.qmd"}')
  assert.equal(Object.hasOwn(classroomSetupRecords({ rendered: {}, solutionsVersion: null }).assignment, 'solutionsVersion'), false)
})
