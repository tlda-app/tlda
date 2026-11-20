import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  artifactIdFor,
  assembleDeckReadBlocks,
  canonicalIdentity,
  captureArtifactsRoot,
  captureRefusal,
  deckDocPath,
  deckDocUrl,
  extractSlidesBridge,
  findReusableCapture,
  fragmentRef,
  identitySatisfies,
  loadPointerRecord,
  mergeCaptureStates,
  parseSlideRange,
  pickOpaqueGround,
  pointerRecordPath,
  readRunnerSha,
  readWalkVersion,
  renderedFrameText,
  resolveCaptureOpts,
  RESOLUTION_PRESETS,
  resolveSelection,
  savePointerRecord,
  sha256Hex,
  unsupportedIdentity,
} from './deck-capture.mjs'
// Runner module import is side-effect-free (main() runs only when invoked
// as a script), so the suite can lock runner-owned capture constants here.
import { CAPTURE_COLOR_SCHEME, slideCaptureClip } from '../../cli/lib/deck-capture.mjs'

const SLIDES = [
  { index: 0, indexh: 0, indexv: 0, title: 'Deck Title', id: 'title-slide', fragmentSteps: 0, frames: 1, sourceLine: null },
  { index: 1, indexh: 1, indexv: 0, title: 'Plain', id: 'plain', fragmentSteps: 0, frames: 1, sourceLine: 9 },
  { index: 2, indexh: 2, indexv: 0, title: 'Grouped', id: 'grouped', fragmentSteps: 4, frames: 5, sourceLine: 20 },
  { index: 3, indexh: 3, indexv: 0, title: 'Plain', id: 'plain-again', fragmentSteps: 1, frames: 2, sourceLine: 34 },
]

test('half capture scales the whole authored slide without reflow or cropping', () => {
  const box = { x: 0, y: 0, w: 1290, h: 1000 }
  const origin = { x: 0, y: 0, contentW: 1290, contentH: 1064, scaleX: 1, scaleY: 1 }
  const full = { w: 1400, h: 6200 }
  const half = { w: 700, h: 6200 }
  assert.deepEqual(slideCaptureClip(box, origin, full, 'full'), { x: 0, y: 0, width: 1290, height: 1000 })
  // Original geometry: a narrow page alone cannot contain the authored slide.
  assert.throws(() => slideCaptureClip(box, origin, half, 'unscaled'), /refusing a cropped capture/)
  const scaled = { ...origin, scaleX: 0.5, scaleY: 0.5 }
  assert.deepEqual(slideCaptureClip(box, scaled, half, 'half'), { x: 0, y: 0, width: 645, height: 500 })
  // Scaling must not certify slide pixels already outside the clone viewport.
  assert.throws(() => slideCaptureClip({ ...box, h: 1065 }, scaled, half, 'overflow'), /refusing a clipped capture/)
  // Nor may it certify a translated rectangle outside the page.
  assert.throws(() => slideCaptureClip(box, { ...scaled, x: 60 }, half, 'shifted'), /refusing a cropped capture/)
})

test('clipped capture refusal reports the measured slide box and clone viewport', () => {
  const box = { x: 0, y: 0, w: 1290, h: 1065 }
  const origin = { x: 0, y: 0, contentW: 1290, contentH: 1064, scaleX: 1, scaleY: 1 }
  assert.throws(
    () => slideCaptureClip(box, origin, { w: 1400, h: 6200 }, 'slide 2 frame 1'),
    error => error.message ===
      'slide 2 frame 1: slide box not fully inside the clone viewport; refusing a clipped capture ' +
      '(slide box {"x":0,"y":0,"w":1290,"h":1065}; clone content viewport 1290×1064)',
  )
})

test('scaled capture rounds outward at each fractional edge', () => {
  const box = { x: 0.5, y: 1.5, w: 1289, h: 999 }
  const origin = { x: 0, y: 0, contentW: 1290, contentH: 1064, scaleX: 0.5, scaleY: 0.5 }
  assert.deepEqual(slideCaptureClip(box, origin, { w: 700, h: 6200 }, 'fractional'), {
    x: 0, y: 0, width: 645, height: 501,
  })
})

test('capture session is pinned light so transparent decks ground readable', () => {
  // The bridged deck renders transparent over the session canvas, and a
  // fresh headless profile resolves the app theme through
  // prefers-color-scheme into dark. A non-light session grounds dark text
  // (#131516) on near-black (#0f0f1a, ~1.1:1) and ships unreadable pixels.
  // This locks the runner's light session; dropping the option must fail
  // here, not silently darken captures.
  assert.equal(CAPTURE_COLOR_SCHEME, 'light')
  // The constant alone proves nothing unless the runner passes it into the
  // page it screenshots with: read the runner source (the way the
  // sha/walk-version tests do) and assert the newPage call wires the
  // constant. Dropping the option — or inlining the string instead of the
  // single source of truth — fails here, not in dark pixels.
  const runnerSource = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'lib', 'deck-capture.mjs'),
    'utf8',
  )
  assert.match(runnerSource, /colorScheme:\s*CAPTURE_COLOR_SCHEME/)
})

test('capture-only slide navigation centers the clone before reporting its box', () => {
  const bridgeSource = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'lib', 'html-injector.mjs'),
    'utf8',
  )
  const captureBranchStart = bridgeSource.indexOf('if (e.data.scrollIntoView === true && !deckLayoutStyle)')
  assert.notEqual(captureBranchStart, -1, 'capture-only scroll branch must remain guarded')
  const captureBranchEnd = bridgeSource.indexOf('setTimeout(function() { reportFragmentState(e.data.requestId); }, 50);', captureBranchStart)
  assert.notEqual(captureBranchEnd, -1, 'capture branch must report the measured slide after scrolling')
  const captureBranch = bridgeSource.slice(captureBranchStart, captureBranchEnd)
  assert.match(captureBranch, /scrollSlideForCapture\(gotoTargetSection \|\|/)
  const helperStart = bridgeSource.indexOf('function scrollSlideForCapture(section,')
  assert.notEqual(helperStart, -1, 'capture scroll helper must exist')
  assert.match(bridgeSource.slice(helperStart), /section\.scrollIntoView\(\{\s*behavior:\s*'instant',\s*block:\s*'center',\s*inline:\s*'center',?\s*\}\)/)
})

test('ranges select 1-based slides; unknown slides error', () => {
  assert.deepEqual(parseSlideRange('1-3,5'), [1, 2, 3, 5])
  assert.deepEqual(parseSlideRange('2'), [2])
  assert.throws(() => parseSlideRange('0'), /bad slide range/)
  assert.throws(() => parseSlideRange('3-2'), /bad slide range/)
  assert.throws(() => parseSlideRange('x'), /bad slide range entry/)
  assert.throws(() => parseSlideRange('x', 'fragment'), /bad fragment range entry/)
  const ok = resolveSelection(SLIDES, { range: '2-3' })
  assert.deepEqual(ok.slides.map(s => s.id), ['plain', 'grouped'])
  assert.equal(ok.frames, null)
  const miss = resolveSelection(SLIDES, { range: '4-6' })
  assert.match(miss.error, /not in this deck: 5, 6/)
  assert.match(resolveSelection(SLIDES, { range: '' }).error, /selects no slides/)
  assert.match(resolveSelection(SLIDES, { range: '  ' }).error, /selects no slides/)
})

test('titles match exactly; duplicates error with candidates, never a guess', () => {
  const solo = resolveSelection(SLIDES, { title: 'Grouped' })
  assert.deepEqual(solo.slides.map(s => s.id), ['grouped'])
  const dup = resolveSelection(SLIDES, { title: 'Plain' })
  assert.match(dup.error, /matches 2 slides/)
  assert.deepEqual(dup.candidates.map(c => c.slideIndex), [2, 4])
  const miss = resolveSelection(SLIDES, { title: 'plain' })
  assert.match(miss.error, /no slide titled exactly/)
  const sub = resolveSelection(SLIDES, { title: 'Plai' })
  assert.match(sub.error, /no slide titled exactly/)
})

test('slideId selects; selectors are exclusive', () => {
  const ok = resolveSelection(SLIDES, { slideId: 'grouped' })
  assert.deepEqual(ok.slides.map(s => s.title), ['Grouped'])
  assert.equal(ok.frames, null)
  assert.match(resolveSelection(SLIDES, { slideId: 'nope' }).error, /no slide with id/)
  assert.match(resolveSelection(SLIDES, { range: '1', title: 'x' }).error, /exactly one/)
  assert.match(resolveSelection(SLIDES, {}).error, /exactly one/)
})

test('slideId must be nonempty and unique, like titles', () => {
  assert.match(resolveSelection(SLIDES, { slideId: '' }).error, /nonempty exact slide id/)
  const dupes = [
    { index: 0, indexh: 0, indexv: 0, title: 'A', id: 'same', fragmentSteps: 0, frames: 1, sourceLine: 1 },
    { index: 1, indexh: 1, indexv: 0, title: 'B', id: 'same', fragmentSteps: 0, frames: 1, sourceLine: 5 },
  ]
  const dup = resolveSelection(dupes, { slideId: 'same' })
  assert.match(dup.error, /matches 2 slides/)
  assert.deepEqual(dup.candidates.map(c => c.slideIndex), [1, 2])
  const idless = [
    { index: 0, indexh: 0, indexv: 0, title: 'A', id: '', fragmentSteps: 0, frames: 1, sourceLine: 1 },
    { index: 1, indexh: 1, indexv: 0, title: 'B', id: '', fragmentSteps: 0, frames: 1, sourceLine: 5 },
  ]
  assert.match(resolveSelection(idless, { slideId: '' }).error, /nonempty exact slide id/)
})

test('fragments default to all states and validate against advertised frames', () => {
  const all = resolveSelection(SLIDES, { range: '3' })
  assert.equal(all.frames, null)
  const some = resolveSelection(SLIDES, { range: '3', fragments: '1-2,5' })
  assert.deepEqual(some.frames, [1, 2, 5])
  assert.match(resolveSelection(SLIDES, { range: '3', fragments: '' }).error, /selects no states/)
  assert.match(resolveSelection(SLIDES, { range: '3', fragments: 'x' }).error, /bad fragment range entry/)
  // Slide 3 ('Grouped') advertises 5 frames; frame 6 exceeds it.
  assert.match(resolveSelection(SLIDES, { range: '3', fragments: '6' }).error, /has 5 frame\(s\)/)
  // Slide 2 ('Plain') has 1 frame, so a shared "1-2" errors naming it.
  const over = resolveSelection(SLIDES, { range: '2-3', fragments: '1-2' })
  assert.match(over.error, /slide 2 "Plain" has 1 frame\(s\)/)
  // Fragments modify any selector, not just ranges.
  const byTitle = resolveSelection(SLIDES, { title: 'Grouped', fragments: '2' })
  assert.deepEqual(byTitle.frames, [2])
})

test('resolutions resolve to named geometries; default is today\'s capture', () => {
  // Omitted/null/full all resolve to the geometry every capture before the
  // parameter used, so default requests hash to pre-parameter artifact ids.
  assert.deepEqual(resolveCaptureOpts(undefined), { viewportW: 1400, viewportH: 6200, dsf: 1 })
  assert.deepEqual(resolveCaptureOpts(null), { viewportW: 1400, viewportH: 6200, dsf: 1 })
  assert.deepEqual(resolveCaptureOpts('full'), { viewportW: 1400, viewportH: 6200, dsf: 1 })
  assert.deepEqual(resolveCaptureOpts('half'), { viewportW: 700, viewportH: 6200, dsf: 1 })
  assert.deepEqual(Object.keys(RESOLUTION_PRESETS), ['full', 'half'])
  assert.throws(() => resolveCaptureOpts('quarter'), /unknown deck capture resolution/)
  assert.throws(() => resolveCaptureOpts(''), /unknown deck capture resolution/)
  // Copies, not aliases: mutating a resolution must not move the preset.
  const a = resolveCaptureOpts('half')
  a.viewportW = 1
  assert.deepEqual(resolveCaptureOpts('half'), { viewportW: 700, viewportH: 6200, dsf: 1 })
})

test('reuse identity refuses across resolutions; artifacts hash apart', () => {
  const base = {
    project: 'd', deckFile: 'deck.html', sourceFile: 'deck.qmd',
    sourceRevision: 'r1', buildId: 'b1', deckBytes: 'h1', bridgeSha: 's1', walkVersion: 1, runnerSha: 'c1',
    capture: resolveCaptureOpts('full'),
  }
  const half = { ...base, capture: resolveCaptureOpts('half') }
  assert.equal(identitySatisfies(base, half), false)
  assert.equal(identitySatisfies(half, base), false)
  assert.notEqual(artifactIdFor(base), artifactIdFor(half))
  // Default (omitted resolution) is byte-identical to today's full capture.
  const def = { ...base, capture: resolveCaptureOpts(undefined) }
  assert.equal(artifactIdFor(def), artifactIdFor(base))
  assert.equal(identitySatisfies(def, base), true)
})

test('reuse identity requires every field; unknowns refuse', () => {
  const base = {
    project: 'd', deckFile: 'deck.html', sourceFile: 'deck.qmd',
    sourceRevision: 'r1', buildId: 'b1', deckBytes: 'h1', bridgeSha: 's1', walkVersion: 1, runnerSha: 'c1',
    capture: { viewportW: 1400, viewportH: 6200, dsf: 1 },
  }
  assert.equal(identitySatisfies(base, { ...base }), true)
  assert.equal(identitySatisfies({ ...base, deckBytes: 'h2' }, base), false)
  assert.equal(identitySatisfies({ ...base, bridgeSha: 's2' }, base), false)
  assert.equal(identitySatisfies({ ...base, walkVersion: 2 }, base), false)
  // Runner bytes are identity: any capture-code change misses, and manifests
  // saved before the leg existed refuse — a fix never serves repaired pixels.
  assert.equal(identitySatisfies({ ...base, runnerSha: 'c2' }, base), false)
  const { runnerSha, ...preRunner } = base
  assert.equal(identitySatisfies(preRunner, base), false)
  assert.equal(identitySatisfies({ ...base, capture: { viewportW: 1400, viewportH: 1000, dsf: 1 } }, base), false)
  // Build-closure revisions decide alongside deckBytes: an asset-only
  // change leaves served HTML identical, so revisions carry that leg.
  assert.equal(identitySatisfies({ ...base, buildId: 'b2' }, base), false)
  assert.equal(identitySatisfies({ ...base, sourceRevision: 'r9' }, base), false)
  // 'unknown' on either side refuses — even both sides, since an
  // asset-only change leaves deck bytes identical and hash-only reuse of an
  // untracked deck would serve stale images as current. Untracked decks
  // error upfront instead (unsupportedIdentity), never looping or lying.
  assert.equal(identitySatisfies({ ...base, buildId: 'unknown' }, base), false)
  assert.equal(identitySatisfies(base, { ...base, sourceRevision: 'unknown' }), false)
  const untracked = { ...base, sourceRevision: 'unknown', buildId: 'unknown' }
  assert.equal(identitySatisfies(untracked, { ...untracked }), false)
  const { walkVersion, ...missing } = base
  assert.equal(identitySatisfies(missing, base), false)
  assert.equal(identitySatisfies(base, null), false)
  assert.equal(artifactIdFor(base), sha256Hex(canonicalIdentity(base)))
  const shuffled = { capture: base.capture, runnerSha: 'c1', walkVersion: 1, bridgeSha: 's1', deckBytes: 'h1', buildId: 'b1', sourceRevision: 'r1', sourceFile: 'deck.qmd', deckFile: 'deck.html', project: 'd' }
  assert.equal(artifactIdFor(shuffled), artifactIdFor(base))
})

test('untracked identities are unsupported for capture; tracked pass', () => {
  const tracked = { sourceRevision: 'r1', buildId: 'b1' }
  assert.equal(unsupportedIdentity(tracked), null)
  assert.match(unsupportedIdentity({ sourceRevision: 'unknown', buildId: 'b1' }), /untracked deck identity/)
  assert.match(unsupportedIdentity({ sourceRevision: 'r1', buildId: 'unknown' }), /untracked deck identity/)
  assert.match(unsupportedIdentity({ sourceRevision: 'unknown', buildId: 'unknown' }), /tracked decks/)
  assert.match(unsupportedIdentity(null), /missing capture identity/)
})

test('restricted classes refuse capture; standard projects pass', () => {
  assert.match(
    captureRefusal({ projectName: 'submission-hw1-alice', pageEntry: { variant: 'slides' } }),
    /student submission/,
  )
  assert.match(
    captureRefusal({ projectName: 'ch1', pageEntry: { variant: 'solutions', source: { file: 'ch1.qmd' } } }),
    /solution/,
  )
  assert.match(
    captureRefusal({ projectName: 'hw0', pageEntry: { source: { file: 'hw0.solutions.qmd' } } }),
    /solution/,
  )
  assert.equal(captureRefusal({ projectName: 'my-deck', pageEntry: { variant: 'slides', source: { file: 'd.qmd' } } }), null)
})

test('bridge extraction needs exactly one recognizable block', () => {
  const bridge = `<script>\nvar params = 1;\n// tlda-fragment-state\n// setCurrentScrollPage\n</script>`
  const html = `<html><head><script src="reveal.js"></script></head><body>${bridge}<script>other</script></body></html>`
  const found = extractSlidesBridge(html)
  assert.ok(found && found.includes('tlda-fragment-state'))
  assert.equal(extractSlidesBridge('<html><body>no bridge</body></html>'), null)
  assert.equal(extractSlidesBridge(`${bridge}${bridge}`), null)
})

test('deck doc URLs keep file slashes with segments encoded', () => {
  // The live 404: a subdirectory deck encoded whole turns `/` into `%2F`,
  // which the /docs/ route never matches. Slashes stay slashes.
  assert.equal(
    deckDocPath('deck-reload-proof', 'decks/chapter-bias-and-coverage-slides.html'),
    '/docs/deck-reload-proof/decks/chapter-bias-and-coverage-slides.html',
  )
  assert.equal(
    deckDocUrl('https://srv/', 'deck-reload-proof', 'decks/chapter-bias-and-coverage-slides.html'),
    'https://srv/docs/deck-reload-proof/decks/chapter-bias-and-coverage-slides.html',
  )
  // Specials inside a segment still encode; the project goes raw.
  assert.equal(deckDocPath('p', 'decks/my deck.html'), '/docs/p/decks/my%20deck.html')
  assert.equal(deckDocPath('submission-hw1-c:ada', 'd.html'), '/docs/submission-hw1-c:ada/d.html')
  assert.equal(deckDocPath('p', 'd.html'), '/docs/p/d.html')
})

test('ground pick takes the first opaque color front to back', () => {
  assert.equal(pickOpaqueGround(['rgb(29, 29, 32)', 'rgb(255, 255, 255)']), 'rgb(29, 29, 32)')
  assert.equal(
    pickOpaqueGround(['transparent', 'rgba(0, 0, 0, 0)', 'rgb(255, 255, 255)', 'rgb(0, 0, 0)']),
    'rgb(255, 255, 255)',
  )
  assert.equal(pickOpaqueGround(['rgba(0,0,0,0)', 'rgba(10, 20, 30, 0)']), null)
  assert.equal(pickOpaqueGround(['transparent']), null)
  assert.equal(pickOpaqueGround([null, '', undefined]), null)
  assert.equal(pickOpaqueGround(null), null)
  // Translucent is not a ground (UI would show through faintly); alpha-1 is.
  assert.equal(pickOpaqueGround(['rgba(0, 0, 0, 0.12)', 'rgb(40, 40, 44)']), 'rgb(40, 40, 44)')
  assert.equal(pickOpaqueGround(['rgba(0, 0, 0, 0.12)']), null)
  assert.equal(pickOpaqueGround(['rgba(0, 0, 0, 1)']), 'rgba(0, 0, 0, 1)')
})

test('fragment refs name the slide id or number plus the frame', () => {
  assert.equal(fragmentRef({ slideIndex: 2, slideId: 'grouped', frame: 1 }), 'grouped:frame-1')
  assert.equal(fragmentRef({ slideIndex: 4, slideId: '', frame: 2 }), 'slide-4:frame-2')
})

test('tab images remain distinct when captured states are merged', () => {
  const normal = { slideIndex: 1, frame: 1, png: 'normal.png' }
  const tab = { ...normal, tabPane: 'proof', tabLabel: 'Proof', png: 'proof.png' }
  assert.deepEqual(mergeCaptureStates([normal], [tab]), [normal, tab])
  const replacement = { ...tab, png: 'new-proof.png' }
  assert.deepEqual(mergeCaptureStates([normal, tab], [replacement]), [normal, replacement])
})

test('capture-state merge unions disjoint ranges with the new capture winning ties', () => {
  const prior = [
    { slideIndex: 1, frame: 1, totalFrames: 1, pngFile: 'slide-1-frame-1.png', pngBytes: 10 },
    { slideIndex: 2, frame: 1, totalFrames: 2, pngFile: 'slide-2-frame-1.png', pngBytes: 11 },
    { slideIndex: 2, frame: 2, totalFrames: 2, pngFile: 'slide-2-frame-2.png', pngBytes: 12 },
  ]
  const fresh = [
    { slideIndex: 2, frame: 2, totalFrames: 2, pngFile: 'slide-2-frame-2.png', pngBytes: 13 },
    { slideIndex: 3, frame: 1, totalFrames: 1, pngFile: 'slide-3-frame-1.png', pngBytes: 14 },
  ]
  const merged = mergeCaptureStates(prior, fresh)
  assert.deepEqual(merged.map(s => [s.slideIndex, s.frame]), [[1, 1], [2, 1], [2, 2], [3, 1]])
  assert.equal(merged.find(s => s.slideIndex === 2 && s.frame === 2).pngBytes, 13)
  assert.deepEqual(mergeCaptureStates(null, fresh).map(s => s.slideIndex), [2, 3])
  assert.deepEqual(mergeCaptureStates(prior, []).map(s => s.slideIndex), [1, 2, 2])
})

test('read blocks interleave pinned headers with image blocks in order', () => {
  const manifest = { artifactId: 'abc123def4567890', capturedAt: '2026-10-08T00:00:00.000Z' }
  const states = [
    { slideIndex: 2, indexh: 2, indexv: 0, slideId: 'grouped', frame: 2, totalFrames: 5, title: 'Grouped', sourceFile: 'deck.qmd', sourceLine: 20, sourceLineIsHeading: false, png: 's2f2.png', pngBytes: 10, text: 'b text', blockCount: 1, figureCount: 0 },
    { slideIndex: 2, indexh: 2, indexv: 0, slideId: 'grouped', frame: 1, totalFrames: 5, title: 'Grouped', sourceFile: 'deck.qmd', sourceLine: 20, sourceLineIsHeading: true, png: 's2f1.png', pngBytes: 8, text: '', blockCount: 0, figureCount: 2 },
  ]
  const { content } = assembleDeckReadBlocks({ states, manifest, pngBytesFor: () => Buffer.alloc(8) })
  assert.equal(content.length, 4)
  assert.deepEqual(content.map(b => b.type), ['text', 'image', 'text', 'image'])
  assert.match(content[0].text, /Slide 2 · frame 1\/5 · Grouped · ref grouped:frame-1/)
  assert.match(content[0].text, /source deck\.qmd:20 \(slide-level: rendered heading source association; exact line unverified\)/)
  assert.match(content[0].text, /artifact abc123def456/)
  assert.match(content[0].text, /Reveal slides have a 1000px base height and stretch downward as needed without vertical clipping\./)
  assert.doesNotMatch(content[2].text, /Reveal slides have a 1000px base height/, 'format note is emitted once per view response')
  assert.match(content[0].text, /2 figure PNG\(s\)/)
  assert.match(content[2].text, /frame 2\/5/)
  assert.match(content[2].text, /first rendered block source association; exact line unverified/)
  assert.doesNotMatch(content[0].text + content[2].text, /exact heading line/)
  assert.match(content[2].text, /b text/)
  assert.equal(content[1].mimeType, 'image/png')
  assert.ok(content[1].data.length > 0)
  assert.throws(
    () => assembleDeckReadBlocks({ states, manifest, pngBytesFor: () => Buffer.alloc(0) }),
    /bytes missing/,
  )
  assert.throws(
    () => assembleDeckReadBlocks({ states, manifest, pngBytesFor: () => Buffer.alloc(10 * 1024 * 1024 + 1) }),
    /over the .* per-image ceiling/,
  )
})

test('read receipts retain each captured slide reset time across disjoint capture merges', () => {
  const manifest = { artifactId: 'abc123def4567890', capturedAt: '2026-10-08T00:00:00.000Z' }
  const state = { indexh: 0, indexv: 0, slideId: 'slide', frame: 1, totalFrames: 1, title: 'Slide' }
  const states = mergeCaptureStates([
    { ...state, slideIndex: 1, fragmentResetElapsedMs: 12_589 },
    { ...state, slideIndex: 2 },
  ], [{ ...state, slideIndex: 3, fragmentResetElapsedMs: 0 }])
  const { content } = assembleDeckReadBlocks({ states, manifest, pngBytesFor: () => Buffer.alloc(8) })
  assert.match(content[0].text, /slide fragment reset: matching reply after 12589 ms/)
  assert.doesNotMatch(content[2].text, /fragment reset/, 'old captures do not invent a duration')
  assert.match(content[4].text, /slide fragment reset: matching reply after 0 ms/)
})

test('pointer record round-trips, caps, and finds reusable captures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-ptr-'))
  const file = pointerRecordPath(dir, 'testing')
  assert.deepEqual(loadPointerRecord(file), { captures: {} })
  assert.equal(captureArtifactsRoot(dir, 'testing'), join(dir, 'deck-capture-artifacts', 'testing'))
  const identity = {
    project: 'd', deckFile: 'deck.html', sourceFile: 'deck.qmd',
    sourceRevision: 'r1', buildId: 'b1', deckBytes: 'h1', bridgeSha: 's1', walkVersion: 1, runnerSha: 'c1',
    capture: { viewportW: 1, viewportH: 1, dsf: 1 },
  }
  const record = { captures: {} }
  for (let i = 0; i < 25; i++) {
    record.captures[`id${i}`] = { identity, savedAt: `2026-01-${String(i + 1).padStart(2, '0')}` }
  }
  savePointerRecord(file, record)
  const back = loadPointerRecord(file)
  assert.equal(Object.keys(back.captures).length, 20)
  assert.ok(!back.captures.id0, 'oldest evicted first')
  assert.ok(findReusableCapture({ captures: { a: { identity } } }, identity))
  assert.equal(findReusableCapture({ captures: { a: { identity } } }, { ...identity, walkVersion: 9 }), null)
})

test('eviction deletes the evicted artifact PNG dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-evict-'))
  const file = pointerRecordPath(dir, 'testing')
  const record = { captures: {} }
  for (let i = 0; i < 21; i++) {
    const pngDir = join(dir, 'pngs', `id${i}`)
    mkdirSync(pngDir, { recursive: true })
    writeFileSync(join(pngDir, 's.png'), 'x')
    record.captures[`id${i}`] = { pngDir, savedAt: `2026-01-${String(i + 1).padStart(2, '0')}` }
  }
  savePointerRecord(file, record)
  assert.equal(existsSync(join(dir, 'pngs', 'id0')), false)
  assert.equal(existsSync(join(dir, 'pngs', 'id20', 's.png')), true)
})

test('walk version reads from the walk source', () => {
  const version = readWalkVersion()
  assert.equal(typeof version, 'number')
  assert.ok(version >= 1)
  assert.equal(readWalkVersion('/nonexistent-root'), null)
})

test('runner sha hashes the runner source', () => {
  const sha = readRunnerSha()
  assert.match(sha, /^[0-9a-f]{64}$/)
  assert.equal(readRunnerSha('/nonexistent-root'), null)
})

test('invoked project root follows the deployed symlink across a release flip', async () => {
  const mod = await import('./deck-capture.mjs')
  assert.equal(typeof mod.invokedProjectRoot, 'function',
    'capture identity must resolve through the invoked (symlinked) entry path, not the symlink-resolved module directory')
  const dir = mkdtempSync(join(tmpdir(), 'tlda-invoked-root-'))
  const release = (name, version) => {
    const root = join(dir, name)
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'mcp-server'), { recursive: true })
    writeFileSync(join(root, 'src', 'linearizeDeckExport.ts'), `export const WALK_VERSION = ${version}\n`)
    return root
  }
  const a = release('release-a', 7)
  const b = release('release-b', 9)
  const current = join(dir, 'current')
  symlinkSync(a, current, 'dir')
  const root = mod.invokedProjectRoot(join(current, 'mcp-server', 'index.mjs'))
  assert.equal(root, current, 'root keeps the symlink component of the invoked entry path')
  assert.equal(readWalkVersion(root), 7)
  rmSync(current)
  symlinkSync(b, current, 'dir')
  assert.equal(readWalkVersion(root), 9, 'the same root reads the newly deployed release after the flip')
  assert.equal(readWalkVersion(mod.invokedProjectRoot(join(dir, 'no-such-entry.mjs'))), readWalkVersion(),
    'an entry path outside this layout falls back to the module project root')
})

test('rendered text marks browser soft-wraps inline with [wrap] and keeps authored breaks as plain newlines', () => {
  const text = renderedFrameText([
    { tag: 'h2', text: 'Power', lines: ['Power'], reflowLines: [] },
    { tag: 'li', text: 'Short single-line bullet.', lines: ['Short single-line bullet.'], reflowLines: [] },
    { tag: 'li', text: 'A bullet long enough to wrap onto a second line', lines: ['A bullet long enough to wrap', 'onto a second line'], reflowLines: [1] },
    {
      tag: 'li',
      text: 'Three visual lines when a bullet wraps twice in the browser',
      lines: ['Three visual lines when', 'a bullet wraps twice', 'in the browser'],
      reflowLines: [1, 2],
    },
    {
      tag: 'p',
      text: 'Lead-in:\nA second line that wraps onto a third',
      lines: ['Lead-in:', 'A second line that wraps', 'onto a third'],
      reflowLines: [2],
    },
    { tag: 'p', text: 'Does it? No.', lines: ['Does it?', 'No.'], reflowLines: [] },
    { tag: 'p', text: 'a b', lines: ['a', 'b'] },
    // Even if DOM textContent differs slightly from measured line text (e.g. inline math spacing),
    // a measured browser wrap must never fall back to unwrapped fullText.
    {
      tag: 'li',
      text: 'Conditional variance Var(Y | X) wraps onto line two',
      lines: ['Conditional variance Var(Y|X) wraps', 'onto line two'],
      reflowLines: [1],
    },
  ])
  assert.equal(
    text,
    [
      'Power',
      'Short single-line bullet.',
      'A bullet long enough to wrap [wrap]\nonto a second line',
      'Three visual lines when [wrap]\na bullet wraps twice [wrap]\nin the browser',
      'Lead-in:\nA second line that wraps [wrap]\nonto a third',
      'Does it?\nNo.',
      'a\nb',
      'Conditional variance Var(Y|X) wraps [wrap]\nonto line two',
    ].join('\n\n'),
  )
})

test('rendered text keeps standalone display-math blocks with empty wrap lines and mixed prose+display-math blocks', () => {
  const text = renderedFrameText([
    { tag: 'p', text: 'Picture to come.', lines: ['Picture to come.'], reflowLines: [] },
    { tag: 'p', text: 'shuffle randomization ~ coin flip randomization = ordinary sampling with replacement', lines: [], reflowLines: [] },
    { tag: 'p', text: 'The displayed estimate is E[Y] = mu', lines: ['The displayed estimate is'], reflowLines: [] },
  ])
  assert.equal(
    text,
    'Picture to come.\n\nshuffle randomization ~ coin flip randomization = ordinary sampling with replacement\n\nThe displayed estimate is E[Y] = mu',
  )
})

test('read receipts surface the walk version when present on the state or manifest identity', () => {
  const manifest = {
    artifactId: 'abc123def4567890',
    capturedAt: '2026-10-08T00:00:00.000Z',
    identity: { sourceRevision: 'rev123', buildId: 'build456', walkVersion: 16 },
  }
  const states = [
    {
      slideIndex: 3,
      indexh: 2,
      indexv: 0,
      slideId: 'check',
      frame: 1,
      totalFrames: 1,
      walkVersion: 16,
      title: 'Check',
      sourceFile: 'deck.qmd',
      sourceLine: 30,
      sourceLineIsHeading: true,
      png: 's3f1.png',
      pngBytes: 8,
      text: 'Check',
      blockCount: 1,
      figureCount: 1,
    },
  ]
  const { content } = assembleDeckReadBlocks({ states, manifest, pngBytesFor: () => Buffer.alloc(8) })
  assert.match(content[0].text, /revision rev123 · build build456 · walk 16 · figures served live, not pinned/)
  assert.match(content[0].text, /1 figure PNG\(s\) embedded in the linear export for this state/)
})
