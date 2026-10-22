#!/usr/bin/env node
// A sentence typed in the browser editor survives someone else writing the
// same file.
//
// Not named `-test.mjs`: it needs the shared browser pool and the live server,
// so bin/run-test-suite.mjs must not pick it up.
//
//   node bin/room-keeps-unsaved-text.mjs [--project NAME] [--file PATH]
//
// The story. You are mid-sentence in the source editor. An agent pushes the
// same chapter — `tlda project push`, another editor's 'theirs', any write
// through the JSON accept carrier. That write is materialized into the room
// unconditionally (`submitRoomFiles` writes the file and calls
// `adoptMaterialized`; `canMaterialize` is not consulted for a requested
// path), and `adoptMaterialized` replaced the room's shared document with the
// writer's bytes. Your words were in that shared document, and there is no
// second copy to merge them back from, so they were gone — measured twice on
// 2026-10-22, present in the room's working file beforehand and in no commit
// or reflog afterwards.
//
// What this checks is the outcome, not the mechanism: after the carrier write,
// the typed marker is in the project's accepted source. It reads the FILE
// rather than the editor's DOM, because the editor renders a window of the
// source and a marker outside that window would read as a loss that did not
// happen.
import assert from 'assert/strict'
import { execFileSync } from 'child_process'

import { getServerUrl } from '../shared/config.mjs'

const flag = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}
const PROJECT = flag('project', 'stale-editor-concentration-0330')
const FILE = flag('file', 'chapters/chapter-concentration.qmd')
const SHAPE = 'shape:room-keeps-unsaved-text'
const SERVER = getServerUrl().replace(/\/$/, '')
const MARKER = `UNSAVED-${Date.now().toString(36).toUpperCase()}`
const api = path => `${SERVER}/api/projects/${encodeURIComponent(PROJECT)}${path}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function pw(args, { timeoutMs = 600_000 } = {}) {
  return execFileSync('tlda-dev', ['pw', ...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
}
function inPage(source) {
  const out = pw(['eval', source])
  const start = out.indexOf('### Result')
  if (start === -1) throw new Error(`pw eval returned no result:\n${out.slice(0, 800)}`)
  const body = out.slice(start + '### Result'.length)
  const end = body.indexOf('### Ran Playwright code')
  const json = (end === -1 ? body : body.slice(0, end)).trim()
  try { return JSON.parse(json) } catch { return json }
}
const servedSource = () => fetch(api(`/source/${encodeURIComponent(FILE)}`)).then(res => {
  assert.ok(res.ok, `could not read ${FILE} from the server: ${res.status}`)
  return res.text()
})

// --- the editor, on the real app surface ---------------------------------
//
// Two things about mounting it that cost an afternoon, both of which look like
// "the editor is broken" rather than "the probe is wrong":
//   - a fleet shape whose userId/deviceId are not THIS browser's is hidden by
//     `isMyFleetShape`, so borrowing another agent's identity from a peer shape
//     mounts a shape that never renders;
//   - with the fleet HUD open, fleet shapes render in the HUD's viewport and
//     not in the main editor, so the main-editor copy is empty. Read whichever
//     copy has a CodeMirror in it.
pw(['setup', '--project', PROJECT])
const mounted = inPage(`() => {
  const ed = window.__tldraw_editor__
  if (!ed) return { error: 'no tldraw editor on window — is the tab on the app?' }
  let identity = null
  try { identity = { userId: 'fleet:' + localStorage.getItem('tlda-identity'), deviceId: localStorage.getItem('tlda-device-id') } } catch (error) { return { error: 'identity unreadable: ' + error.message } }
  if (!identity.deviceId || identity.userId === 'fleet:null') return { error: 'this browser has no fleet identity yet' }
  const id = ${JSON.stringify(SHAPE)}
  if (!ed.getShape(id)) {
    ed.createShape({ id, type: 'fleet-source-editor', x: 1020, y: 300,
      props: { w: 820, h: 560, file: ${JSON.stringify(FILE)}, line: 1, title: 'Source', userId: identity.userId, deviceId: identity.deviceId } })
  }
  return new Promise(resolve => {
    const started = Date.now()
    const poll = setInterval(() => {
      const el = [...document.querySelectorAll('[data-shape-id="' + id + '"]')].find(e => e.querySelector('.cm-content'))
      if (el) {
        clearInterval(poll)
        resolve({ mounted: true, identity, chars: el.querySelector('.cm-content').textContent.length, waitedMs: Date.now() - started })
      } else if (Date.now() - started > 60000) {
        clearInterval(poll)
        resolve({ mounted: false, identity, copies: document.querySelectorAll('[data-shape-id="' + id + '"]').length })
      }
    }, 300)
  })
}`)
assert.ok(!mounted.error, `could not mount the source editor: ${mounted.error}`)
assert.ok(mounted.mounted, `the source editor shape did not render a CodeMirror: ${JSON.stringify(mounted)}`)
console.log(`editor mounted as ${mounted.identity.userId}/${mounted.identity.deviceId} after ${mounted.waitedMs}ms`)

// --- type, and let a peer write the same file in the same breath ---------
//
// The insert and the peer's push happen in one page turn, so the room is
// holding unpublished text when the carrier write lands. The peer's content is
// the room's own published text plus a different suffix: both sides change one
// line, which is a real collision rather than a stale whole-file overwrite
// that would delete the marker by construction.
const raced = inPage(`() => {
  const el = [...document.querySelectorAll('[data-shape-id="${SHAPE}"]')].find(e => e.querySelector('.cm-content'))
  const content = el.querySelector('.cm-content')
  const view = (content.cmView && content.cmView.view) || (content.cmTile && content.cmTile.view) || window.__source_editor_view__
  if (!view) return { noView: true }
  const api = path => '/api/projects/' + ${JSON.stringify(encodeURIComponent(PROJECT))} + path
  return fetch(api('/source/' + ${JSON.stringify(encodeURIComponent(FILE))}))
    .then(res => res.text())
    .then(published => {
      const end = view.state.doc.length
      view.dispatch({ changes: { from: end, to: end, insert: ' ${MARKER} typed in the editor.' } })
      const peer = published.replace(/\\n*$/, '') + ' PEER-${MARKER} wrote the same line.\\n'
      // The head can move between reading it and pushing — the room may still
      // be publishing an earlier edit — and a stale-base refusal is that race,
      // not the behaviour under test. Re-read and try again.
      const push = attempt => fetch(api('/source-head')).then(r => r.json()).then(({ revision }) =>
        fetch(api('/source-room/files'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: [{ path: ${JSON.stringify(FILE)}, content: peer }], sourceManifest: [${JSON.stringify(FILE)}], editedBy: 'peer-writer', expectedRevision: revision }),
        }).then(res => res.json().then(body => {
          if (res.status === 409 && body && body.status === 'stale-base' && attempt < 4) {
            return new Promise(r => setTimeout(r, 3000)).then(() => push(attempt + 1))
          }
          return { pushStatus: res.status, body, typedAt: end, attempts: attempt }
        })))
      return push(1)
    })
}`)
assert.ok(!raced.noView, 'the EditorView is not reachable from the DOM on this build, so nothing could be typed into the room')
assert.equal(raced.pushStatus, 202, `the peer write was not accepted: ${JSON.stringify(raced.body).slice(0, 300)}`)
console.log(`typed ${MARKER} at ${raced.typedAt}; peer write accepted as ${String(raced.body?.revision).slice(0, 7)}`)

// The room's flush is an idle boundary plus a settle and a build queue, so
// give it room; report what the file holds rather than how long it took.
let served = ''
for (let waited = 0; waited < 120_000; waited += 5_000) {
  await sleep(5_000)
  served = await servedSource()
  if (served.includes(MARKER)) break
}
const peerMarker = `PEER-${MARKER}`
console.log(`served source: ${served.length} bytes; typed marker ${served.includes(MARKER) ? 'present' : 'ABSENT'}; peer marker ${served.includes(peerMarker) ? 'present' : 'absent'}`)
assert.ok(
  served.includes(MARKER),
  `The sentence typed in the open editor is not in ${PROJECT}'s accepted source after the peer write.\n`
  + `    Typed: ${MARKER}\n`
  + `    The editor held it (it reached the room's working file) and the carrier write replaced it.\n`
  + '    That is the loss this checks for: words typed in the browser, gone, with no conflict shown.',
)
console.log('PASS — the editor\'s unsaved sentence survived a carrier write to the same file')
