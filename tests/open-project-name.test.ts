import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveOpenProjectName, openProjectName } from '../src/openProjectName'

// The open project for chip/pill/materialize POSTs. Regression: the chip
// path read ?project= alone, so every chip in a tab whose URL does not
// carry it (pathname route, in-app navigation) failed with "no open
// document" before contacting the server. Observed 2026-10-06: six clicks
// on a frontend.md chip, six toasts, zero POSTs.

test('project context wins over the URL', () => {
  assert.equal(
    resolveOpenProjectName({
      contextName: 'chapter-standard-deviation',
      search: '?project=other',
      pathname: '/docs/third/app/x',
    }),
    'chapter-standard-deviation',
  )
})

test('?project= is used when there is no context', () => {
  assert.equal(
    resolveOpenProjectName({ search: '?project=scratch-main&foo=1', pathname: '/' }),
    'scratch-main',
  )
})

test('a docs pathname route names the project without ?project=', () => {
  assert.equal(
    resolveOpenProjectName({ search: '', pathname: '/docs/chapter-standard-deviation/app/index' }),
    'chapter-standard-deviation',
  )
  assert.equal(
    resolveOpenProjectName({ search: '?course=qtm285', pathname: '/docs/chapter-standard-deviation/static/index' }),
    'chapter-standard-deviation',
  )
})

test('a project-less route resolves to null', () => {
  assert.equal(resolveOpenProjectName({ search: '', pathname: '/' }), null)
  assert.equal(resolveOpenProjectName({ search: '', pathname: '/app/somewhere' }), null)
  assert.equal(resolveOpenProjectName({}), null)
})

test('an empty context name falls through to the URL', () => {
  assert.equal(
    resolveOpenProjectName({ contextName: '', search: '?project=scratch-main', pathname: '/' }),
    'scratch-main',
  )
  assert.equal(
    resolveOpenProjectName({ contextName: null, search: '?project=', pathname: '/docs/p/app/x' }),
    'p',
  )
})

test('a percent-encoded pathname project decodes', () => {
  assert.equal(
    resolveOpenProjectName({ search: '', pathname: '/docs/my%20project/app/x' }),
    'my project',
  )
})

test('the window wrapper returns the context name outside a browser', () => {
  assert.equal(openProjectName('paper'), 'paper')
  assert.equal(openProjectName(null), null)
  assert.equal(openProjectName(), null)
})
