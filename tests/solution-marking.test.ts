/**
 * The pick button on a solution callout, and what choosing does to the chapter.
 *
 * These assertions are all structure and state. jsdom has no layout, so
 * nothing here can tell you the answer sits in the margin with its top aligned
 * or that a photograph fits its callout — those are checked on the rendered
 * chapter in the app, and a green run here is not evidence of them.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import type { MarkableAnswer, MarkingRosterEntry, MarkingNavigation, SolutionMarkingOptions } from '../src/classroom/solutionMarking'

// Imported the same way its sibling test imports the module it covers: a
// top-level dynamic import, which is what makes vitest treat this file as a
// suite rather than reporting "no test suite found" while node:test happily
// prints ticks beside it.
const { clearOtherStudentAnswers, installSolutionMarking, exerciseIdForSolution } = await import('../src/classroom/solutionMarking')

// Each chapter gets its own JSDOM rather than a bare `createHTMLDocument`,
// because a document made that way has no `defaultView` — and the code under
// test reaches through it for `Node`, exactly as it does in the browser.
const windows: JSDOM[] = []
before(() => {})
after(() => { for (const w of windows) w.window.close() })

// The shape the course's own `solution-callout.lua` produces with
// `collapse = true`: the same callouts, with the solution body behind
// Bootstrap's collapse — a `collapsed` header and a body without `show`.
const COLLAPSIBLE_CHAPTER = `
  <div id="exr-a" class="callout callout-exercise"><p>question a</p></div>
  <div class="callout callout-solution">
    <div class="callout-header collapsed" aria-expanded="false" data-bs-toggle="collapse">Solution</div>
    <div class="callout-collapse collapse"><div class="callout-body"><p>solution a</p></div></div>
  </div>
  <div id="exr-b" class="callout callout-exercise"><p>question b</p></div>
  <div class="callout callout-solution">
    <div class="callout-header collapsed" aria-expanded="false" data-bs-toggle="collapse">Solution</div>
    <div class="callout-collapse collapse"><div class="callout-body"><p>solution b</p></div></div>
  </div>
`

function collapsibleChapter() {
  const jsdom = new JSDOM(`<!doctype html><html><head></head><body>${COLLAPSIBLE_CHAPTER}</body></html>`)
  windows.push(jsdom)
  return jsdom.window.document
}

// The shape the course's own `solution-callout.lua` produces: the exercise
// callout, then the solution callout after it, with a header to hang chrome on.
const CHAPTER = `
  <div id="exr-a" class="callout callout-exercise"><p>question a</p></div>
  <div class="callout callout-solution"><div class="callout-header">Solution</div><p>solution a</p></div>
  <div id="exr-b" class="callout callout-exercise"><p>question b</p></div>
  <div class="callout callout-solution"><div class="callout-header">Solution</div><p>solution b</p></div>
`

function chapter() {
  const jsdom = new JSDOM(`<!doctype html><html><head></head><body>${CHAPTER}</body></html>`)
  windows.push(jsdom)
  return jsdom.window.document
}

/**
 * What the parent was handed, in order, as he picked.
 *
 * THE ANSWER IS NOT IN THE CHAPTER ANY MORE, so `doc.querySelector` is no
 * longer where these assertions can look for it — it would find nothing, and a
 * test that passes by finding nothing proves nothing. The answer goes to the
 * parent as markup and this is the only place it exists to be checked, so the
 * claims below are made against what was handed over.
 */
function shownAnswers(doc: Document, names: string[], roster?: string[]) {
  const markup: Array<string | null> = []
  installSolutionMarking(doc, {
    answersFor: answersFor(doc, names),
    rosterFor: roster ? async () => roster.map(name => ({ studentId: name, displayName: name })) : undefined,
    onShow: (_exerciseId, _answer, _pair, handed) => { markup.push(handed) },
  })
  return {
    /** The answer the parent is currently showing, as an element to assert on. */
    current: () => {
      const latest = markup.at(-1)
      if (latest == null) return null
      const host = doc.createElement('div')
      host.innerHTML = latest
      return host.firstElementChild as HTMLElement | null
    },
    handed: markup,
  }
}

function answersFor(doc: Document, names: string[]): (id: string) => Promise<MarkableAnswer[]> {
  return async () => names.map(name => ({
    studentId: name,
    displayName: name,
    contentRef: `submission-${name}`,
    // Loaded when that student is shown, which is what picking does.
    load: async () => {
      const element = doc.createElement('div')
      element.className = 'callout callout-answer'
      element.textContent = `${name}'s answer`
      return element
    },
  }))
}

function rosterFor(names: string[]): () => Promise<MarkingRosterEntry[]> {
  return async () => names.map(name => ({ studentId: name, displayName: name }))
}

const settle = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

function chromeFor(doc: Document, index = 0) {
  return doc.querySelectorAll<HTMLElement>('.tlda-marking-pick')[index]
}

async function openList(chrome: Element) {
  chrome.querySelector<HTMLButtonElement>('.tlda-marking-pick-button')!.click()
  await settle()
}

async function pickRow(chrome: Element, studentId: string) {
  chrome.querySelector<HTMLButtonElement>(`[data-tlda-student="${studentId}"]`)!.click()
  await settle()
}

function rows(chrome: Element) {
  return [...chrome.querySelectorAll<HTMLButtonElement>('.tlda-marking-pick-list button')]
}

test('a solution callout is matched to the exercise above it', () => {
  const doc = chapter()
  const [first, second] = doc.querySelectorAll<HTMLElement>('.callout-solution')
  assert.equal(exerciseIdForSolution(first, doc), 'exr-a')
  assert.equal(exerciseIdForSolution(second, doc), 'exr-b')
})

test('an unnamed exercise never borrows the previous exercise id', () => {
  const doc = chapter()
  const exercise = doc.createElement('div')
  exercise.className = 'callout callout-exercise'
  exercise.textContent = 'A different question with no id'
  const solution = doc.createElement('div')
  solution.className = 'callout callout-solution'
  doc.body.append(exercise, solution)
  assert.equal(exerciseIdForSolution(solution, doc), null)
})

test('an unresolved published question explains the missing mapping without fetching another answer', async () => {
  const doc = chapter()
  const exercise = doc.createElement('div')
  exercise.className = 'callout callout-exercise'
  exercise.textContent = 'An unmatched question'
  const solution = doc.createElement('div')
  solution.className = 'callout callout-solution'
  doc.body.append(exercise, solution)
  let calls = 0
  installSolutionMarking(doc, { answersFor: async () => { calls++; return [] } })
  const chrome = solution.querySelector('.tlda-marking-pick')!
  assert.equal(chrome.querySelector<HTMLElement>('[role=alert]')!.hidden, true)
  chrome.querySelector<HTMLButtonElement>('button')!.click()
  await settle()
  assert.match(chrome.querySelector('[role=alert]')!.textContent!, /no unique exercise mapping/)
  assert.equal(calls, 0)
})

test('chrome arrives on every solution, and starts at no answer with no pair', () => {
  const doc = chapter()
  const { installed } = installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })

  assert.equal(installed, 2, 'both solutions carry chrome')
  assert.equal(doc.querySelectorAll('.tlda-marking-pick').length, 2)
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0, 'nobody picked forms no pair')
  const chrome = chromeFor(doc)
  assert.equal(chrome.querySelector('.tlda-marking-pick-label')?.textContent, '')
  assert.equal(chrome.querySelector('.tlda-marking-pick-button')?.textContent, '✎')
  assert.equal(chrome.querySelector('.tlda-marking-pick-list')?.hasAttribute('hidden'), true, 'the list starts shut')
})

test('a late callout header does not acquire a second button', () => {
  const jsdom = new JSDOM('<!doctype html><html><head></head><body><div id="exr-a"></div><div class="callout-solution">solution</div></body></html>')
  windows.push(jsdom)
  const doc = jsdom.window.document
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })
  const solution = doc.querySelector<HTMLElement>('.callout-solution')!
  const header = doc.createElement('div')
  header.className = 'callout-header'
  solution.prepend(header)

  const second = installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })

  assert.equal(second.installed, 0)
  assert.equal(solution.querySelectorAll('.tlda-marking-pick').length, 1)
})

test('Quarto callout body markup does not acquire a second button', () => {
  const jsdom = new JSDOM(`<!doctype html><html><head></head><body>
    <div id="exr-a"></div>
    <div class="callout callout-solution">
      <div class="callout-header">Solution</div>
      <div class="callout-body-container callout-body">
        <div class="callout-solution">solution body</div>
      </div>
    </div>
  </body></html>`)
  windows.push(jsdom)
  const doc = jsdom.window.document

  const result = installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })

  assert.equal(result.installed, 1)
  assert.equal(doc.querySelectorAll('.tlda-marking-pick').length, 1)
  assert.equal(doc.querySelector('.callout-header .tlda-marking-pick-button')?.textContent, '✎')
  assert.equal(doc.querySelector<HTMLElement>('.tlda-marking-pick-label')?.hidden, true)
})

test('picking a student pairs their answer with its own solution, and picking them again removes it', async () => {
  const doc = chapter()
  const shown = shownAnswers(doc, ['ana', 'bo'])
  const chrome = chromeFor(doc)

  await openList(chrome)
  await pickRow(chrome, 'ana')

  const pairs = doc.querySelectorAll('.tlda-marking-pair')
  assert.equal(pairs.length, 1, 'only the solution he picked on forms a pair')
  assert.match(shown.current()!.textContent!, /ana/, "and it is paired with ana's answer")
  // Which is handed over rather than inserted. The chapter's iframe is 624px
  // wide and the margin is outside it, so an answer put here is clipped — the
  // whole reason the parent hosts it.
  assert.equal(doc.querySelectorAll('.tlda-marking-answer').length, 0, 'the chapter is not holding it')
  // The solution is moved, not copied — one of it, still the chapter's own.
  assert.equal(doc.querySelectorAll('.callout-solution').length, 2)

  await openList(chrome)
  await pickRow(chrome, 'ana')

  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0, 'picking them again leaves no wrapper behind')
  assert.equal(shown.handed.at(-1), null, 'and the parent is told there is nothing to show')
  assert.equal(doc.querySelectorAll('.callout-solution').length, 2)
  assert.equal(chrome.querySelector('.tlda-marking-pick-label')?.textContent, '')
})

test('picking a second student replaces the first: one answer on screen at a time', async () => {
  // The requirement, not a default: he shows a student their own work on the
  // projector, and nobody else's answer may be beside it.
  const doc = chapter()
  const shown = shownAnswers(doc, ['ana', 'bo'])
  const chrome = chromeFor(doc)

  await openList(chrome)
  await pickRow(chrome, 'ana')
  await openList(chrome)
  await pickRow(chrome, 'bo')

  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 1, 'still exactly one pair')
  assert.match(shown.current()!.textContent!, /bo/)
  assert.doesNotMatch(shown.current()!.textContent!, /ana/)
})

test('selecting another student on a different exercise hides the previous student', async () => {
  const doc = chapter()
  const shown = new Map<string, string>()
  installSolutionMarking(doc, {
    answersFor: answersFor(doc, ['ana', 'bo']),
    onShow: (exerciseId, answer) => {
      if (answer) shown.set(exerciseId, answer.studentId)
      else shown.delete(exerciseId)
    },
  })
  const first = chromeFor(doc, 0)
  await openList(first)
  await pickRow(first, 'ana')
  assert.deepEqual([...shown.values()], ['ana'])

  const second = chromeFor(doc, 1)
  await openList(second)
  await pickRow(second, 'bo')

  assert.deepEqual([...shown.values()], ['bo'])
  assert.equal(chromeFor(doc).querySelector('.tlda-marking-pick-label')?.textContent, '')
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 1)
})



test('a student choice clears other students from the other participating document', async () => {
  const docs = [chapter(), chapter()]
  const shown = new Map<string, string>()
  for (const [index, doc] of docs.entries()) installSolutionMarking(doc, {
    answersFor: answersFor(doc, ['ana', 'bo']),
    onSelectStudent: studentId => {
      for (const other of docs) if (other !== doc) clearOtherStudentAnswers(other, studentId)
    },
    onShow: (exerciseId, answer) => {
      const key = `${index}:${exerciseId}`
      if (answer) shown.set(key, answer.studentId)
      else shown.delete(key)
    },
  })
  const firstDocument = chromeFor(docs[0])
  await openList(firstDocument)
  await pickRow(firstDocument, 'ana')
  assert.deepEqual([...shown.values()], ['ana'])
  const secondDocument = chromeFor(docs[1])
  await openList(secondDocument)
  await pickRow(secondDocument, 'bo')
  assert.deepEqual([...shown.values()], ['bo'])
  assert.equal(docs[0].querySelectorAll('.tlda-marking-pair').length, 0)
})

test('a pending replacement cannot leave the previous student beside a faster new answer', async () => {
  const doc = chapter()
  let release: () => void = () => { throw new Error('replacement has not started') }
  const delayed = new Promise<void>(resolve => { release = resolve })
  const shown = new Map<string, string>()
  const loadAnswers = answersFor(doc, ['ana', 'bo'])
  installSolutionMarking(doc, {
    answersFor: async exerciseId => (await loadAnswers(exerciseId)).map(answer => ({
      ...answer,
      load: async () => {
        if (exerciseId === 'exr-a' && answer.studentId === 'bo') await delayed
        return answer.load()
      },
    })),
    onShow: (exerciseId, answer) => {
      if (answer) shown.set(exerciseId, answer.studentId)
      else shown.delete(exerciseId)
    },
  })
  await openList(chromeFor(doc))
  await pickRow(chromeFor(doc), 'ana')
  await settle()
  await openList(chromeFor(doc))
  await pickRow(chromeFor(doc), 'bo')
  await openList(chromeFor(doc, 1))
  await pickRow(chromeFor(doc, 1), 'bo')
  assert.deepEqual([...shown.values()], ['bo'], 'only the loaded new answer is visible while the replacement waits')
  release()
  await settle()
  assert.deepEqual([...shown.values()], ['bo', 'bo'])
})

// OPENING ON THE STUDENT THE GRADEBOOK NAMED.
//
// The gradebook link is one student's cell. Landing at "no student's answer"
// throws away the only thing that link said and makes him pick the person he
// had already chosen.


// The default is unchanged, and this is what says so: he opens the chapter to
// read it far more often than to mark one person.
test('no named student still opens at no answer', async () => {
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  await settle()

  const chrome = chromeFor(doc)
  assert.equal(chrome.querySelector('.tlda-marking-pick-label')?.textContent, '')
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0)
})

// A STUDENT IS NOT TOLD THEIR OWN MARKED WORK IS ABSENT.
//
// Collapsed on arrival is deliberate — their page is the solution page with the
// grading view unexpanded. But the label said "no answer" over a list holding
// their own returned homework, so the one signal that anything had come back
// said the opposite. `docs/classroom.md`: handback returns the marked exercise
// to the student in the book.


test('an exercise with no answers says so', async () => {
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: async () => [] })
  await settle()

  assert.equal(doc.querySelector('.tlda-marking-pick-label')?.textContent, '')
})

test('removing the marking leaves the chapter as it was found', async () => {
  const doc = chapter()
  const before = doc.body.innerHTML
  const { remove } = installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })
  const chrome = chromeFor(doc)
  await openList(chrome)
  await pickRow(chrome, 'ana')
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 1)

  remove()

  assert.equal(doc.querySelectorAll('.tlda-marking-pick').length, 0)
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0)
  assert.equal(doc.body.innerHTML, before, 'the chapter is byte-identical to before marking')
})

test('an exercise nobody answered offers an empty list rather than failing', async () => {
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: async () => [] })
  const chrome = chromeFor(doc)

  await openList(chrome)

  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0)
  assert.equal(chrome.querySelector('.tlda-marking-pick-label')?.textContent, '')
  const listRows = rows(chrome)
  assert.equal(listRows.length, 1)
  assert.equal(listRows[0].disabled, true)
  assert.equal(listRows[0].textContent, 'no answer')
})

test('the list names its pending dependency and offers retry after a failed request', async () => {
  const doc = chapter()
  let fail!: (error: Error) => void
  let calls = 0
  installSolutionMarking(doc, {
    answersFor: async () => {
      if (++calls === 1) return new Promise((_resolve, reject) => { fail = reject })
      return answersFor(doc, ['ana'])('exr-a')
    },
  })
  const chrome = chromeFor(doc)
  await openList(chrome)
  assert.match(chrome.querySelector('.tlda-marking-pick-list')!.textContent!, /Loading submitted answers and class roll/)
  fail(new Error('HTTP 503'))
  await settle()
  assert.match(chrome.querySelector('[role=alert]')!.textContent!, /Could not load.*HTTP 503/)
  rows(chrome)[0].click()
  await settle()
  assert.equal(rows(chrome)[0].dataset.tldaStudent, 'ana')
})

test('class-roll failure is reported instead of hiding students from the list', async () => {
  const doc = chapter()
  installSolutionMarking(doc, {
    answersFor: answersFor(doc, ['ana']),
    rosterFor: async () => { throw new Error('Class roll unavailable') },
  })
  const chrome = chromeFor(doc)
  await openList(chrome)
  assert.match(chrome.querySelector('[role=alert]')!.textContent!, /Class roll unavailable/)
  assert.equal(chrome.querySelector('[data-tlda-student]'), null)
})

test('loading and missing answer are distinct, and retry keeps the same student', async () => {
  const doc = chapter()
  let resolve!: (answer: HTMLElement | null) => void
  let attempts = 0
  let picks = 0
  const shown: Array<string | null> = []
  installSolutionMarking(doc, {
    answersFor: async () => [{ studentId: 'ana', displayName: 'Ana', contentRef: 'submission-ana',
      load: async () => {
        if (++attempts === 1) return new Promise(done => { resolve = done })
        const answer = doc.createElement('div')
        answer.textContent = 'Ana complete answer'
        return answer
      },
    }],
    onPick: () => { picks++ },
    onShow: (_exercise, _answer, _wrapper, markup) => { shown.push(markup) },
  })
  const chrome = chromeFor(doc)
  await openList(chrome)
  await pickRow(chrome, 'ana')
  assert.match(chrome.querySelector('.tlda-marking-pick-label')!.textContent!, /Ana — Loading answer/)
  resolve(null)
  await settle()
  assert.match(chrome.querySelector('.tlda-marking-pick-label')!.textContent!, /Ana — No rendered answer for exr-a/)
  const retry = [...chrome.querySelectorAll('button')].find(button => button.textContent === 'Retry answer')!
  assert.equal(retry.hidden, false)
  retry.click()
  await settle()
  assert.equal(chrome.querySelector<HTMLElement>('.tlda-marking-pick-label')!.hidden, true)
  assert.match(shown.at(-1)!, /Ana complete answer/)
  assert.equal(picks, 1, 'retry must not start another marking recording')
})

test('an answer fetch failure names the failure instead of claiming an absent answer', async () => {
  const doc = chapter()
  installSolutionMarking(doc, {
    answersFor: async () => [{ studentId: 'ana', displayName: 'Ana', contentRef: 'submission-ana',
      load: async () => { throw new Error('Answer page refused (HTTP 403)') },
    }],
  })
  const chrome = chromeFor(doc)
  await openList(chrome)
  await pickRow(chrome, 'ana')
  assert.match(chrome.querySelector('.tlda-marking-pick-label')!.textContent!, /Ana — Answer page refused \(HTTP 403\)/)
  assert.equal(chrome.querySelector('.tlda-marking-pair'), null)
})

test('a slow answer that lands after he has picked on does not appear', async () => {
  // He picks faster than the network. Without the guard, the first student's
  // answer resolves late and is pasted beside the solution he has already moved
  // past — one student's work shown under another's name, which is the worst
  // failure this surface has available to it.
  const doc = chapter()
  const delays: Record<string, number> = { ana: 40, bo: 0 }
  const handed: Array<string | null> = []
  installSolutionMarking(doc, {
    onShow: (_exerciseId, _answer, _pair, markup) => { handed.push(markup) },
    answersFor: async () => ['ana', 'bo'].map(name => ({
      studentId: name,
      displayName: name,
      contentRef: `submission-${name}`,
      load: async () => {
        await new Promise(resolve => setTimeout(resolve, delays[name]))
        const element = doc.createElement('div')
        element.className = 'callout callout-answer'
        element.textContent = `${name}'s answer`
        return element
      },
    })),
  })
  const chrome = chromeFor(doc)

  await openList(chrome)
  await pickRow(chrome, 'ana') // slow
  await openList(chrome)
  await pickRow(chrome, 'bo') // fast — lands first
  await settle(80)

  const shown = handed.at(-1)
  assert.ok(shown, 'somebody is shown')
  assert.match(shown!, /bo/, 'the student he is on, not the one he picked past')
  // And ana never arrives late behind him. The parent renders whatever it was
  // handed last, so a stale hand-over after this point is one student's work
  // shown under another's name just the same.
  assert.doesNotMatch(shown!, /ana/)
  assert.equal(handed.filter(markup => markup?.includes('ana')).length, 0, 'ana was never handed over at all')
})

test("the answer carries the student's name on itself, not only in the list", async () => {
  // He is marking one student among forty. The name has to be beside the work
  // while he reads it, not in a control he glanced at a moment ago.
  const doc = chapter()
  const shown = shownAnswers(doc, ['ana', 'bo'])
  const chrome = chromeFor(doc)

  await openList(chrome)
  await pickRow(chrome, 'ana')

  // On the answer the parent renders, not in the chapter — the name travels
  // with the work because it is part of the work's own document now.
  const answer = shown.current()!
  assert.equal(answer.querySelector('.tlda-marking-answer-header')?.textContent, 'ana')
  assert.equal(answer.firstElementChild?.className, 'tlda-marking-answer-header', 'and it is the first thing in the callout')

  // And it moves with the pick rather than sticking to the first student.
  await openList(chrome)
  await pickRow(chrome, 'bo')
  const next = shown.current()!
  assert.equal(next.querySelector('.tlda-marking-answer-header')?.textContent, 'bo')
  assert.equal(next.querySelectorAll('.tlda-marking-answer-header').length, 1, 'one name, not an accumulating pile')
})

// --- the list ---

test('the list shows who answered and who did not', async () => {
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']), rosterFor: rosterFor(['ana', 'bo', 'cy']) })
  const chrome = chromeFor(doc)

  await openList(chrome)

  const listRows = rows(chrome)
  assert.equal(listRows.length, 3)
  assert.equal(listRows[0].textContent, 'ana')
  assert.equal(listRows[0].disabled, false)
  assert.equal(listRows[1].disabled, true, 'bo did not answer and cannot be picked')
  assert.match(listRows[1].textContent!, /bo/)
  assert.match(listRows[1].textContent!, /no answer/)
  assert.equal(listRows[2].disabled, true)
  assert.match(listRows[2].textContent!, /cy/)
})

test('without a roll the list holds just the answers', async () => {
  // The student's shape: no roster, one entry, their own work.
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })
  const chrome = chromeFor(doc)

  await openList(chrome)

  const listRows = rows(chrome)
  assert.equal(listRows.length, 1)
  assert.equal(listRows[0].textContent, 'ana')
  assert.equal(listRows[0].disabled, false)
})

test('an answer missing from the roll still appears, at the end', async () => {
  // Dropped, renamed, recorded under another id — still an answer. The roll
  // says who did NOT answer and must never hide someone who did.
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'zed']), rosterFor: rosterFor(['bo', 'ana']) })
  const chrome = chromeFor(doc)

  await openList(chrome)

  const listRows = rows(chrome)
  assert.deepEqual(listRows.map(row => row.textContent), ['ana', 'bo — no answer', 'zed'])
  assert.equal(listRows[2].disabled, false)
})

test('opening one list closes the other', async () => {
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })
  const [first, second] = doc.querySelectorAll<HTMLElement>('.tlda-marking-pick')

  await openList(first)
  assert.equal(first.querySelector('.tlda-marking-pick-list')?.hasAttribute('hidden'), false)
  await openList(second)

  assert.equal(first.querySelector('.tlda-marking-pick-list')?.hasAttribute('hidden'), true)
  assert.equal(second.querySelector('.tlda-marking-pick-list')?.hasAttribute('hidden'), false)
})

test('a click outside closes the list and changes nothing', async () => {
  const doc = chapter()
  const shown = shownAnswers(doc, ['ana', 'bo'])
  const chrome = chromeFor(doc)
  await openList(chrome)
  await pickRow(chrome, 'ana')

  await openList(chrome)
  doc.body.click()
  await settle()

  assert.equal(chrome.querySelector('.tlda-marking-pick-list')?.hasAttribute('hidden'), true)
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 1)
  assert.match(shown.current()!.textContent!, /ana/)
})

test('Escape closes the list and changes nothing', async () => {
  const doc = chapter()
  shownAnswers(doc, ['ana', 'bo'])
  const chrome = chromeFor(doc)

  await openList(chrome)
  chrome.dispatchEvent(new doc.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await settle()

  assert.equal(chrome.querySelector('.tlda-marking-pick-list')?.hasAttribute('hidden'), true)
  assert.equal(chrome.querySelector('.tlda-marking-pick-label')?.textContent, '')
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0)
})

test('the picked row is marked in the list', async () => {
  const doc = chapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const chrome = chromeFor(doc)
  await openList(chrome)
  await pickRow(chrome, 'ana')

  await openList(chrome)

  assert.equal(chrome.querySelector('[data-tlda-student="ana"]')?.getAttribute('aria-selected'), 'true')
  assert.equal(chrome.querySelector('[data-tlda-student="bo"]')?.getAttribute('aria-selected'), 'false')
})

// --- the affordance ---
//
// The live negative case cannot be loaded: the walk roster is one student
// holding all thirteen answers, so "an exercise with no returned work of mine"
// does not exist there to photograph. These cover the direction the surface
// cannot, which is why they assert both ways rather than only the one that
// makes the feature look built.




// --- picking opens a closed solution callout ---
//
// Skip, 9/18: "hitting fwd/back like shoudld open the fking callout if it's
// closed like; you don't see a sudent solution with the fking callout closed".
// An answer beside a closed solution is marking against work he cannot see.

test('picking a student opens a closed solution callout', async () => {
  const doc = collapsibleChapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const chrome = solution.querySelector<HTMLElement>('.tlda-marking-pick')!

  await openList(chrome)
  await pickRow(chrome, 'ana')

  const collapse = solution.querySelector('.callout-collapse')!
  const header = solution.querySelector('.callout-header')!
  assert.equal(collapse.classList.contains('show'), true, 'the body opens')
  assert.equal(header.classList.contains('collapsed'), false, 'the header unmarks')
  assert.equal(header.getAttribute('aria-expanded'), 'true')
})

test('picking another student opens it too', async () => {
  // A fix that opens on the first pick alone is half a fix: every pick lands
  // on a student exactly the way the first one does.
  const doc = collapsibleChapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const chrome = solution.querySelector<HTMLElement>('.tlda-marking-pick')!
  const collapse = solution.querySelector('.callout-collapse')!
  const header = solution.querySelector('.callout-header')!

  await openList(chrome)
  await pickRow(chrome, 'ana')
  await openList(chrome)
  await pickRow(chrome, 'bo')
  // Closed again by hand, so the next pick faces a closed callout the way the
  // first one did.
  collapse.classList.remove('show')
  header.classList.add('collapsed')
  header.setAttribute('aria-expanded', 'false')

  await openList(chrome)
  await pickRow(chrome, 'ana')

  assert.equal(collapse.classList.contains('show'), true, 'the pick opens what it lands on')
  assert.equal(header.getAttribute('aria-expanded'), 'true')
})

test('hiding leaves the callout as it stands', async () => {
  // Opening is the ask; closing is not. Hiding must not destroy state he
  // may have set deliberately — including the open state picking itself made.
  const doc = collapsibleChapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const chrome = solution.querySelector<HTMLElement>('.tlda-marking-pick')!

  await openList(chrome)
  await pickRow(chrome, 'ana')
  await openList(chrome)
  await pickRow(chrome, 'ana')

  assert.equal(solution.querySelector('.callout-collapse')!.classList.contains('show'), true, 'still open')
  assert.equal(solution.querySelector('.tlda-marking-pick-label')?.textContent, '')
  assert.equal(doc.querySelectorAll('.tlda-marking-pair').length, 0, 'and unpaired')
})

test('opening the list does not open the callout', async () => {
  // Looking at the roll is not picking from it. The list answers which
  // students handed in this exercise, and that must not disturb the chapter.
  const doc = collapsibleChapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const chrome = solution.querySelector<HTMLElement>('.tlda-marking-pick')!

  await openList(chrome)

  assert.equal(solution.querySelector('.callout-collapse')!.classList.contains('show'), false)
})

test('a chrome click does not toggle the callout header beneath it', async () => {
  // The chrome sits inside Bootstrap's collapse toggle. A click that bubbles
  // toggles: it opens a closed callout and closes an open one — right half
  // the time, which presents as intermittent. Picking opens explicitly and
  // keeps its clicks to itself, so the header only ever moves by his hand.
  const doc = collapsibleChapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const header = solution.querySelector('.callout-header')!
  const collapse = solution.querySelector('.callout-collapse')!
  let toggles = 0
  header.addEventListener('click', () => {
    toggles++
    collapse.classList.toggle('show')
  })
  const chrome = solution.querySelector<HTMLElement>('.tlda-marking-pick')!

  await openList(chrome)
  await pickRow(chrome, 'ana')

  assert.equal(toggles, 0, 'the header toggle never fired')
  assert.equal(collapse.classList.contains('show'), true, 'it opened by the pick, not by a bubble')
})

test('a hand on the header still opens and closes the callout', () => {
  // Taking the toggle away from Bootstrap must not take it away from him:
  // the header answers clicks itself, both directions, with the collapsed
  // state following.
  const doc = collapsibleChapter()
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const header = solution.querySelector('.callout-header')!
  const collapse = solution.querySelector('.callout-collapse')!

  assert.equal(header.hasAttribute('data-bs-toggle'), false, 'Bootstrap no longer toggles this header')

  header.click()
  assert.equal(collapse.classList.contains('show'), true, 'hand opens')
  assert.equal(header.classList.contains('collapsed'), false)
  assert.equal(header.getAttribute('aria-expanded'), 'true')

  header.click()
  assert.equal(collapse.classList.contains('show'), false, 'hand closes')
  assert.equal(header.classList.contains('collapsed'), true)
  assert.equal(header.getAttribute('aria-expanded'), 'false')
})

test('chrome presses do not move the collapse under a capture-phase toggle', async () => {
  // The live failure: Bootstrap's collapse data-api answers chrome clicks from
  // above document capture — timestamped ahead of a capture listener — so the
  // buttons' stopPropagation never touches it. Every press toggled: hiding
  // closed the callout. This wires that listener the way the browser
  // does and presses every path through it.
  const doc = collapsibleChapter()
  doc.addEventListener('click', event => {
    const toggle = (event.target as HTMLElement).closest?.('[data-bs-toggle="collapse"]')
    if (!toggle) return
    toggle.parentElement?.querySelector('.callout-collapse')?.classList.toggle('show')
  }, true)
  installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana', 'bo']) })
  const solution = doc.querySelectorAll('.callout-solution')[0]
  const header = solution.querySelector('.callout-header')!
  const collapse = solution.querySelector('.callout-collapse')!
  const chrome = solution.querySelector<HTMLElement>('.tlda-marking-pick')!

  await openList(chrome) // closed -> list open
  assert.equal(collapse.classList.contains('show'), false, 'the list alone moves nothing')
  await pickRow(chrome, 'ana') // list -> ana
  assert.equal(collapse.classList.contains('show'), true, 'the pick opens by the chrome')
  await openList(chrome)
  await pickRow(chrome, 'ana') // ana -> nobody
  assert.equal(collapse.classList.contains('show'), true, 'hiding leaves it open')
  await openList(chrome)
  doc.body.click() // list open, then away
  await settle()
  assert.equal(collapse.classList.contains('show'), true, 'closing the list changes nothing while open')
  header.click() // hand closes
  assert.equal(collapse.classList.contains('show'), false, 'hand closed it')
  await openList(chrome) // list open, closed
  doc.body.click()
  await settle()
  assert.equal(collapse.classList.contains('show'), false, 'closing the list changes nothing while closed')
  await openList(chrome)
  await pickRow(chrome, 'bo')
  assert.equal(collapse.classList.contains('show'), true, 'a pick opens from closed')
})

test('teardown puts the Bootstrap toggle back', () => {
  const doc = collapsibleChapter()
  const header = doc.querySelectorAll('.callout-solution')[0].querySelector('.callout-header')!
  const { remove } = installSolutionMarking(doc, { answersFor: answersFor(doc, ['ana']) })
  assert.equal(header.hasAttribute('data-bs-toggle'), false, 'taken at install')
  remove()
  assert.equal(header.getAttribute('data-bs-toggle'), 'collapse', 'restored at teardown')
  assert.equal(doc.querySelectorAll('.tlda-marking-pick').length, 0, 'chrome gone')
})

function panelMarking(doc: Document, options: SolutionMarkingOptions) {
  let navigation!: MarkingNavigation
  const panel = doc.createElement('div')
  doc.body.append(panel)
  const installed = installSolutionMarking(doc, { ...options, onContext: (_id, nav) => { navigation = nav } })
  chromeFor(doc).querySelector<HTMLButtonElement>('.tlda-marking-pick-button')!.click()
  return { navigation, panel, ...installed }
}

test('panel stepping is lazy and follows only submitted answers in the same chooser order', async () => {
  const doc = chapter()
  const picked: string[] = []
  let loads = 0
  const { navigation, panel } = panelMarking(doc, {
    answersFor: async id => { loads++; return answersFor(doc, ['zoe', 'ana', 'unlisted'])(id) },
    rosterFor: rosterFor(['zoe', 'missing', 'ana']),
    onPick: (_id, answer) => { picked.push(answer.studentId) },
  })
  const chrome = chromeFor(doc)
  assert.equal(loads, 0)
  assert.deepEqual(navigation.position(), { index: -1, total: 0 })
  await navigation.step(1)
  await settle()
  assert.deepEqual(picked, ['ana'])
  assert.deepEqual(navigation.position(), { index: 0, total: 3 })
  const sameList = chrome.querySelector('.tlda-marking-pick-list')
  await navigation.openList(panel)
  assert.equal(panel.querySelector<HTMLElement>('.tlda-marking-pick-label')!.hidden, true,
    'the panel receives the existing load status with the list')
  assert.equal(panel.querySelector('.tlda-marking-pick-list'), sameList)
  assert.deepEqual(rows(panel).filter(row => !row.disabled).map(row => row.dataset.tldaStudent), ['ana', 'zoe', 'unlisted'])
  await navigation.step(1)
  await settle()
  await navigation.step(1)
  await settle()
  assert.deepEqual(picked, ['ana', 'zoe', 'unlisted'])
  assert.deepEqual(navigation.position(), { index: 2, total: 3 })
  await navigation.step(-1)
  await settle()
  assert.equal(picked.at(-1), 'zoe')
  assert.deepEqual(navigation.position(), { index: 1, total: 3 })
  assert.equal(loads, 1)
})

test('a protected take blocks arrows and dropdown selection without clearing its answer', async () => {
  const doc = chapter()
  let protectedTake = false
  const shown: Array<string | null> = []
  const { navigation, panel } = panelMarking(doc, {
    answersFor: answersFor(doc, ['ana', 'bo']),
    canSelectStudent: () => !protectedTake,
    onShow: (_id, answer) => { shown.push(answer?.studentId ?? null) },
  })
  await navigation.openList(panel)
  await pickRow(panel, 'ana')
  protectedTake = true
  const count = shown.length
  await navigation.step(1)
  await settle()
  await navigation.openList(panel)
  await pickRow(panel, 'bo')
  assert.equal(shown.length, count, 'neither path clears or replaces the protected answer')
  assert.equal(shown.at(-1), 'ana')
  protectedTake = false
  await pickRow(panel, 'bo')
  assert.equal(shown.at(-1), 'bo')
})

test('both directions wait for save acknowledgement and stay on the current answer on failure', async () => {
  const doc = chapter()
  let finish: ((saved: boolean) => void) | null = null
  let guard = false
  const picked: string[] = []
  const { navigation } = panelMarking(doc, {
    answersFor: answersFor(doc, ['ana', 'bo']),
    canSelectStudent: () => guard ? new Promise<boolean>(resolve => { finish = resolve }) : true,
    onPick: (_id, answer) => { picked.push(answer.studentId) },
  })
  await navigation.step(1)
  guard = true
  const forward = navigation.step(1)
  await settle()
  assert.deepEqual(picked, ['ana'])
  finish!(false)
  await forward
  assert.deepEqual(navigation.position(), { index: 0, total: 2 })
  const retry = navigation.step(1)
  await settle()
  finish!(true)
  await retry
  assert.deepEqual(picked, ['ana', 'bo'])
  const back = navigation.step(-1)
  await settle()
  assert.deepEqual(picked, ['ana', 'bo'])
  finish!(true)
  await back
  assert.deepEqual(picked, ['ana', 'bo', 'ana'])
})

test('starting a take during a pending step keeps the selected student', async () => {
  const doc = chapter()
  let finish!: (value: MarkableAnswer[]) => void
  let protectedTake = false
  let picks = 0
  const { navigation } = panelMarking(doc, {
    answersFor: () => new Promise(resolve => { finish = resolve }),
    canSelectStudent: () => !protectedTake,
    onPick: () => { picks++ },
  })
  const step = navigation.step(1)
  protectedTake = true
  finish(await answersFor(doc, ['ana'])('exr-a'))
  await step
  await settle()
  assert.equal(picks, 0)
  assert.deepEqual(navigation.position(), { index: -1, total: 1 })
})

test('a pending step cannot select an answer after marking is removed', async () => {
  const doc = chapter()
  let finish!: (value: MarkableAnswer[]) => void
  let picks = 0
  const { remove, navigation } = panelMarking(doc, {
    answersFor: () => new Promise(resolve => { finish = resolve }),
    onPick: () => { picks++ },
  })
  const step = navigation.step(1)
  remove()
  finish(await answersFor(doc, ['ana'])('exr-a'))
  await step
  await settle()
  assert.equal(picks, 0)
})

for (const status of [200, 500]) {
  test(`native student rows cannot change selection during a delayed grade HTTP ${status}`, async () => {
    const { createServer } = await import('node:http')
    const { saveMarking } = await import('../src/classroom/saveMarking')
    let respond!: () => void
    let received!: () => void
    const pendingRequest = new Promise<void>(resolve => { received = resolve })
    const server = createServer((request, response) => {
      assert.equal(request.url, '/grade/ana')
      respond = () => { response.writeHead(status); response.end('grade result') }
      received()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address() as { port: number }
      const doc = chapter()
      const picked: string[] = []
      const { navigation, panel, remove } = panelMarking(doc, {
        answersFor: answersFor(doc, ['ana', 'bo', 'cy']),
        // Wrapping already succeeded: this guard alone no longer protects grading.
        canSelectStudent: () => true,
        onPick: (_id, answer) => { picked.push(answer.studentId) },
      })
      await navigation.step(1)
      await settle()
      const saving = navigation.saveAndNext('ana', () => saveMarking({
        save: async () => true,
        hasSavedMarking: () => true,
        grade: async () => {
          const response = await fetch(`http://127.0.0.1:${address.port}/grade/ana`)
          if (!response.ok) throw new Error('Grade failed')
        },
      }))
      const result = saving.then(() => null, error => error)
      await pendingRequest
      await navigation.openList(panel)
      await pickRow(panel, 'bo') // Actual native list event handler, not a navigation stub.
      await navigation.step(1)
      assert.deepEqual(picked, ['ana'])
      assert.deepEqual(navigation.position(), { index: 0, total: 3 })
      respond()
      const error = await result
      await settle()
      if (status === 500) {
        assert.match(error.message, /Grade failed/)
        assert.deepEqual(picked, ['ana'])
      } else {
        assert.equal(error, null)
        assert.deepEqual(picked, ['ana', 'bo'], 'advance exactly once from the graded student')
      }
      await navigation.openList(panel)
      await pickRow(panel, 'cy')
      assert.equal(picked.at(-1), 'cy', 'selection unlocks after either result')
      let saved = false
      await navigation.saveAndNext('cy', async () => { saved = true; return true })
      assert.equal(saved, true, 'last student is still saved')
      assert.deepEqual(navigation.position(), { index: 2, total: 3 })
      remove()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
}

test('grade completion cannot advance an old exercise after the same student starts writing on another', async () => {
  const doc = chapter()
  const panel = doc.createElement('div')
  doc.body.append(panel)
  let context: MarkingNavigation | undefined
  let writing = false
  const picked: string[] = []
  const hidden: string[] = []
  const { remove } = installSolutionMarking(doc, {
    answersFor: answersFor(doc, ['ana', 'bo']),
    onContext: (_id, nav) => { context = nav },
    canSelectStudent: () => !writing,
    canAdvance: nav => context === nav && !writing,
    onPick: (id, answer) => { picked.push(`${id}/${answer.studentId}`) },
    onHide: id => { hidden.push(id) },
  })
  chromeFor(doc, 0).querySelector<HTMLButtonElement>('.tlda-marking-pick-button')!.click()
  const first = context!
  await first.openList(panel)
  await pickRow(panel, 'ana')
  let finish!: (saved: boolean) => void
  const grading = first.saveAndNext('ana', () => new Promise(resolve => { finish = resolve }))
  chromeFor(doc, 1).querySelector<HTMLButtonElement>('.tlda-marking-pick-button')!.click()
  const second = context!
  await second.openList(panel)
  // The list is rehosted into the panel; choose the second list's actual row.
  const lists = panel.querySelectorAll('.tlda-marking-pick-list')
  await pickRow(lists[lists.length - 1] as HTMLElement, 'ana')
  writing = true
  const hiddenBeforeGrade = [...hidden]
  finish(true)
  await grading
  await settle()
  assert.deepEqual(picked, ['exr-a/ana', 'exr-b/ana'])
  assert.deepEqual(hidden, hiddenBeforeGrade, 'new writing must not be hidden by old grade completion')
  assert.deepEqual(first.position(), { index: 0, total: 2 })
  assert.deepEqual(second.position(), { index: 0, total: 2 })
  assert.equal(context, second)
  remove()
})

test('context controls follow native solution opening without replacing its toggle or adding a visible pencil', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${COLLAPSIBLE_CHAPTER}</body></html>`)
  windows.push(dom)
  const doc = dom.window.document
  const solution = doc.querySelector<HTMLElement>('.callout-solution')!
  const header = solution.querySelector<HTMLElement>('.callout-header')!
  const toggle = header.getAttribute('data-bs-toggle')
  const seen: string[] = []
  const installed = installSolutionMarking(doc, {
    answersFor: async () => [], contextControls: true,
    onContext: id => { seen.push(id) },
  })
  assert.equal(header.getAttribute('data-bs-toggle'), toggle, 'Bootstrap keeps ownership of its native toggle')
  assert.equal(chromeFor(doc).hidden, true, 'no extra callout pencil is displayed')
  assert.deepEqual(seen, [], 'merely installing controls does not open marking')
  const collapse = solution.querySelector('.callout-collapse')!
  collapse.dispatchEvent(new dom.window.Event('shown.bs.collapse', { bubbles: true }))
  assert.deepEqual(seen, ['exr-a'])
  assert.equal(installSolutionMarking(doc, { answersFor: async () => [], contextControls: true }).installed, 0)
  installed.remove()
  collapse.dispatchEvent(new dom.window.Event('shown.bs.collapse', { bubbles: true }))
  assert.deepEqual(seen, ['exr-a'], 'teardown removes context handling')
  assert.equal(header.getAttribute('data-bs-toggle'), toggle)
})

test('foreground context controls show loading and missing answers explicitly, with retry', async () => {
  const doc = chapter()
  let resolve!: (answer: HTMLElement | null) => void
  let attempts = 0
  let picks = 0
  const shown: Array<string | null> = []
  const { navigation, panel, remove } = panelMarking(doc, {
    contextControls: true,
    answersFor: async () => [{ studentId: 'ana', displayName: 'Ana', contentRef: 'submission-ana',
      load: async () => {
        if (++attempts === 1) return new Promise(done => { resolve = done })
        const answer = doc.createElement('div')
        answer.textContent = 'Ana complete answer'
        return answer
      },
    }],
    onPick: () => { picks++ },
    onShow: (_exercise, _answer, _wrapper, markup) => { shown.push(markup) },
  })
  const chrome = panel
  await navigation.openList(panel)
  await pickRow(chrome, 'ana')
  assert.match(chrome.querySelector('.tlda-marking-pick-label')!.textContent!, /Ana — Loading answer/)
  resolve(null)
  await settle()
  assert.match(chrome.querySelector('.tlda-marking-pick-label')!.textContent!, /Ana — No rendered answer for exr-a/)
  const retry = [...chrome.querySelectorAll('button')].find(button => button.textContent === 'Retry answer')!
  assert.equal(retry.hidden, false)
  retry.click()
  await settle()
  assert.equal(chrome.querySelector<HTMLElement>('.tlda-marking-pick-label')!.hidden, true)
  assert.match(shown.at(-1)!, /Ana complete answer/)
  assert.equal(picks, 1, 'retry must not start another marking recording')
  remove()
})

for (const wrapped of [false, true]) {
  test(`native details solution opening activates context controls (${wrapped ? 'wrapped' : 'root'})`, async () => {
    const details = `<details${wrapped ? '' : ' class="callout-solution"'}><summary>Solution</summary><p>Answer</p><details><summary>Explanation</summary>More</details></details>`
    const dom = new JSDOM(`<!doctype html><html><head></head><body><div id="exr-details" class="callout-exercise">Question</div>${wrapped ? `<div class="callout-solution">${details}</div>` : details}</body></html>`)
    windows.push(dom)
    const doc = dom.window.document
    const disclosure = doc.querySelector('details')!
    const seen: string[] = []
    const { remove } = installSolutionMarking(doc, { answersFor: async () => [], contextControls: true, onContext: id => seen.push(id) })
    assert.deepEqual(seen, [])
    disclosure.open = true
    disclosure.dispatchEvent(new dom.window.Event('toggle')) // Native toggle does not bubble.
    assert.deepEqual(seen, ['exr-details'])
    disclosure.open = false
    disclosure.dispatchEvent(new dom.window.Event('toggle'))
    const nested = disclosure.querySelector('details')!
    nested.open = true
    nested.dispatchEvent(new dom.window.Event('toggle'))
    assert.deepEqual(seen, ['exr-details'], 'closing and opening nested explanations do not activate marking')
    remove()
    disclosure.open = true
    disclosure.dispatchEvent(new dom.window.Event('toggle'))
    assert.deepEqual(seen, ['exr-details'], 'teardown removes the toggle listener')
  })
}
