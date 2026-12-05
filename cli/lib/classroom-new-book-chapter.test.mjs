import assert from 'node:assert/strict'
import test from 'node:test'
import { parse } from 'yaml'

import { withBookChapter } from './classroom-new.mjs'

// The course book's chapter list as it stands: parts, then top-level homework
// entries, then the reference chapters the new item is inserted before.
const COURSE = `book:
  chapters:
    - part: part3.qmd
      chapters:
        - chapters/chapter-many-groups.qmd
    - part: part4.qmd
      chapters:
        - chapters/chapter-trees.qmd
    - homework/homework-06.qmd
    - homework/homework-07.qmd
    - chapters/chapter-programming-reference.qmd
    - references.qmd
`

const chapters = text => parse(text).book.chapters

test('a new chapter after a top-level entry joins the top-level list', () => {
  const out = withBookChapter(COURSE, 'chapters/chapter-new.qmd')
  const list = chapters(out)
  assert.ok(list.includes('homework/homework-07.qmd'), `homework-07 is still its own entry:\n${out}`)
  assert.ok(list.includes('chapters/chapter-new.qmd'), `the new chapter is its own entry:\n${out}`)
  assert.equal(list.indexOf('chapters/chapter-new.qmd'), list.indexOf('chapters/chapter-programming-reference.qmd') - 1)
})

test('a new chapter after a part joins that part', () => {
  const lastIsPart = COURSE.replace('    - homework/homework-06.qmd\n    - homework/homework-07.qmd\n', '')
  const out = withBookChapter(lastIsPart, 'chapters/chapter-new.qmd')
  const part4 = chapters(out).find(entry => entry?.part === 'part4.qmd')
  assert.deepEqual(part4.chapters, ['chapters/chapter-trees.qmd', 'chapters/chapter-new.qmd'], out)
})
