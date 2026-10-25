/**
 * Nothing published must not read like a failure.
 *
 * Measured on the preview store, 2026-10-25: `GET /page-info.json` answers
 * HTTP 200 with `text/html` — the app shell, because an unmatched path falls
 * back to it. The hook checked `response.ok`, which passed, and handed the
 * shell to `response.json()`. The instructor's gradebook then showed
 *
 *   Open submitted work — Unexpected token '<', "<!doctype "... is not valid JSON
 *
 * in the slot where "No unique published solution is recorded for this
 * assignment." belongs. That sentence already exists in GradebookWorkspace
 * and is reached when `publication.error` is empty, so absence must resolve
 * quietly rather than throw.
 *
 * A real failure is not absence and must still be reported.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isAbsentPublication } from '../shared/classroom-publication-page.mjs'

test('the measured preview case counts as absent, not as an error', () => {
  assert.equal(isAbsentPublication(200, 'text/html'), true)
  assert.equal(isAbsentPublication(200, 'text/html; charset=utf-8'), true)
})

test('a 404 counts as absent, which is what the server will send once it stops falling back', () => {
  assert.equal(isAbsentPublication(404, 'application/json'), true)
  assert.equal(isAbsentPublication(404, 'text/html'), true)
})

test('a real publication is not absent, and still gets parsed', () => {
  assert.equal(isAbsentPublication(200, 'application/json'), false)
  assert.equal(isAbsentPublication(200, 'application/json; charset=utf-8'), false)
  assert.equal(isAbsentPublication(200, 'APPLICATION/JSON'), false)
})

test('a genuine failure is not absence and must still be reported', () => {
  assert.equal(isAbsentPublication(500, 'text/html'), false)
  assert.equal(isAbsentPublication(502, 'application/json'), false)
  assert.equal(isAbsentPublication(401, 'application/json'), false)
})

test('a success with no content-type at all is absence, not a parse attempt', () => {
  assert.equal(isAbsentPublication(200, null), true)
  assert.equal(isAbsentPublication(204, ''), true)
})
