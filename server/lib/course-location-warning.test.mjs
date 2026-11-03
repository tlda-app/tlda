import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { createDocumentManifest, writeDocumentManifest } from './document-manifest.mjs'
import { courseLocationWarnings, hasCourseExerciseCallouts } from './course-location-warning.mjs'

async function output(t, { slides = false, html = '<h1>Ordinary article</h1>' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teaching-location-output-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  writeDocumentManifest(dir, createDocumentManifest({ format: 'qmd', mainFile: 'lesson.qmd' },
    [{ file: 'lesson.html', width: 1041, height: 1000 }],
    { view: { kind: slides ? 'slides' : 'html-pages', capabilities: { presentation: true, sourceMapping: true, searchableText: true } } }))
  await writeFile(join(dir, 'lesson.html'), html)
  return dir
}

const outside = { insideCourse: false, sourceDir: '/work/lesson', courseDir: '/work/course', observedAt: '2026-01-01T00:00:00.000Z' }

test('a deck outside the configured course adds a dated existing-card warning', async t => {
  const outputRoot = await output(t, { slides: true })
  const calls = []
  const warnings = await courseLocationWarnings({ project: 'lesson', primaryBook: 'course', outputRoot,
    checkLocation: async (...args) => { calls.push(args); return outside } })
  assert.deepEqual(calls, [['lesson', 'course']])
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].category, 'course')
  assert.equal(warnings[0].file, 'lesson.qmd')
  for (const text of ['deck outside', '/work/lesson', '/work/course', outside.observedAt]) assert.ok(warnings[0].message.includes(text))
})

test('rendered exercise callouts qualify; scripts and escaped examples do not', async t => {
  let calls = 0
  const checkLocation = async () => { calls++; return outside }
  const options = { project: 'lesson', primaryBook: 'course', checkLocation }
  const plain = await output(t, { html: '<script>const sample = \'<div class="callout-exercise">\'</script><pre>&lt;div class="callout-exercise"&gt;</pre><!-- <div class="callout-exercise"> -->' })
  assert.deepEqual(await courseLocationWarnings({ ...options, outputRoot: plain }), [])
  assert.equal(calls, 1)
  const exercise = await output(t, { html: '<div class="callout callout-exercise"><h2>Try it</h2></div>' })
  const warnings = await courseLocationWarnings({ ...options, outputRoot: exercise })
  assert.match(warnings[0].message, /exercise callouts outside/)
  assert.equal(calls, 2)
  const deferred = await output(t, { html: '<template><div class="callout-exercise">Exercise shown on demand</div></template>' })
  assert.equal((await courseLocationWarnings({ ...options, outputRoot: deferred })).length, 1)
})

test('inside, unknown, primary and unconfigured cases add no location claim', async t => {
  const outputRoot = await output(t, { slides: true })
  const options = { project: 'lesson', primaryBook: 'course', outputRoot }
  assert.deepEqual(await courseLocationWarnings({ ...options, checkLocation: async () => ({ ...outside, insideCourse: true }) }), [])
  assert.deepEqual(await courseLocationWarnings({ ...options, checkLocation: async () => null }), [])
  const mustNotRead = async () => { throw Error('No location read expected') }
  assert.deepEqual(await courseLocationWarnings({ ...options, primaryBook: null, checkLocation: mustNotRead }), [])
  assert.deepEqual(await courseLocationWarnings({ ...options, project: 'course', checkLocation: mustNotRead }), [])
})

test('inside and unknown locations skip HTML reads; outside still reads it', async t => {
  const outputRoot = await output(t)
  await rm(join(outputRoot, 'lesson.html'))
  const options = { project: 'lesson', primaryBook: 'course', outputRoot }
  assert.deepEqual(await courseLocationWarnings({ ...options, checkLocation: async () => ({ insideCourse: true }) }), [])
  assert.deepEqual(await courseLocationWarnings({ ...options, checkLocation: async () => null }), [])
  await assert.rejects(courseLocationWarnings({ ...options, checkLocation: async () => outside }), /ENOENT/)
})

test('a stalled optional scan rejects at its deadline and its real worker exits', { timeout: 2000 }, async t => {
  let worker
  let exited
  t.after(() => worker?.terminate())
  const start = performance.now()
  await assert.rejects(hasCourseExerciseCallouts([], { timeoutMs: 100, createWorker: () => {
    worker = new Worker('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)', { eval: true })
    exited = new Promise(resolve => worker.once('exit', resolve))
    return worker
  } }), /scan timed out after 100 ms/)
  assert.ok(performance.now() - start < 1500, 'the caller is released without waiting for a scan result')
  assert.equal(await exited, 1, 'forced termination actually stopped the stalled worker')
})
