/**
 * A missing JSON document must be missing, not the app shell.
 *
 * Measured on the preview store, 2026-10-25: `GET /page-info.json` answered
 * HTTP 200 with `text/html` — the SPA catch-all — so the instructor's
 * gradebook parsed the shell and showed
 *
 *   Open submitted work — Unexpected token '<', "<!doctype "... is not valid JSON
 *
 * where "No unique published solution is recorded for this assignment."
 * belongs. The 200 is what hides it: the caller believes it succeeded.
 *
 * The route already refuses content-hashed assets for the same reason. This
 * extends that to anything a caller will parse as JSON, and to nothing else.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spaFallbackRefusal } from '../shared/spa-fallback-refusal.mjs'

test('the measured case is refused, so the caller sees a 404 rather than HTML', () => {
  assert.equal(spaFallbackRefusal('/page-info.json'), 'json-document')
  assert.equal(spaFallbackRefusal('/files/page-info.json'), 'json-document')
  assert.equal(spaFallbackRefusal('/manifest.json'), 'json-document')
  assert.equal(spaFallbackRefusal('/TOC.JSON'), 'json-document')
})

test('ordinary app routes still get the shell', () => {
  assert.equal(spaFallbackRefusal('/'), null)
  assert.equal(spaFallbackRefusal('/app.html'), null)
  assert.equal(spaFallbackRefusal('/some/client/route'), null)
  assert.equal(spaFallbackRefusal('/project/thing-json'), null)
  assert.equal(spaFallbackRefusal('/a.json.html'), null)
})

test('the guards that were already there still refuse', () => {
  assert.equal(spaFallbackRefusal('/api/anything'), 'api-or-docs')
  assert.equal(spaFallbackRefusal('/docs/x/app/y.html'), 'api-or-docs')
  assert.equal(spaFallbackRefusal('/assets/index-abc123.js'), 'built-asset')
})
