// A server with no projects opens the index, empty, like any other index: a
// fresh self-hosted install has no projects, and that is not an error.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { manifestLaunch } from '../src/manifestLaunch.mjs'

test('no projects opens the index once the retries are spent, never an error', () => {
  assert.deepEqual(manifestLaunch([], null, false), { retry: true }, 'a starting server may not have listed its projects yet')
  assert.deepEqual(manifestLaunch([], null, true), { index: true })
  assert.deepEqual(manifestLaunch([], 'gone', true), { index: true }, 'a remembered project that no longer exists does not change that')
})

test('one project, or the one a reader launch resumes, opens; otherwise the index', () => {
  assert.deepEqual(manifestLaunch(['paper'], null, false), { open: 'paper' })
  assert.deepEqual(manifestLaunch(['a', 'b'], 'b', false), { open: 'b' })
  assert.deepEqual(manifestLaunch(['a', 'b'], 'gone', false), { index: true })
  assert.deepEqual(manifestLaunch(['a', 'b'], null, true), { index: true })
})

test('the app takes its launch from manifestLaunch and has no empty-server error left', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /manifestLaunch\(Object\.keys\(manifest\), last, i === attempts - 1\)/)
  assert.doesNotMatch(app, /No documents found\. Use `tlda create`/)
})
