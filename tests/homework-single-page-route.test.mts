import assert from 'node:assert/strict'
import test from 'node:test'

import { presentationRoute } from '../src/presentationRoute.ts'
import { routedAppPageNumber } from '../src/routedAppPageNumber.ts'

// An authoring build links a homework once, as the whole assignment
// (`server/lib/book-link.mjs` authoringPages). Every app address for it --
// the project, the handout's name, the solutions file's name -- opens that page.
const PAGES = [{ src: '/docs/homework-07/homework/homework-07-solutions.html', source: { file: 'homework/homework-07.qmd' } }]

test('the handout and the solutions addresses both resolve to the single homework page', () => {
  for (const path of ['/docs/homework-07/app/homework/homework-07.html', '/docs/homework-07/app/homework/homework-07-solutions.html']) {
    assert.equal(routedAppPageNumber(presentationRoute(path), PAGES), 1, path)
  }
})

test('the bare project address names no page, so the document opens on its only page', () => {
  const route = presentationRoute('/docs/homework-07/app/')
  assert.ok(route)
  assert.equal(route.location, '')
  assert.equal(routedAppPageNumber(route, PAGES), null)
  assert.equal(PAGES.length, 1)
})

test('counterfactual: an address for another homework does not resolve to this one', () => {
  assert.equal(routedAppPageNumber(presentationRoute('/docs/homework-07/app/homework/homework-06.html'), PAGES), null)
})
