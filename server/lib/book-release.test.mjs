import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { annotateReleased, documentReady, readReleaseRule } from './book-release.mjs'

// The course's current files, copied from qtm285-1 at 39883d731: its real
// bin/generate-index.py and the real front matter of chapters (bodies omitted;
// the rule reads only the front matter).
const COURSE = new URL('./fixtures/course-release/', import.meta.url)
const course = path => readFileSync(new URL(path, COURSE), 'utf8')

test('the accepted ready values come from the course file, not from this module', () => {
  assert.deepEqual([...readReleaseRule(course('bin/generate-index.py')).values].sort(), ['1', 'on', 'true', 'yes'])
  // A course that widened or narrowed the rule changes the answer here with no edit in tlda.
  const changed = course('bin/generate-index.py').replace('READY_VALUES = {"true", "yes", "on", "1"}', 'READY_VALUES = {"released"}')
  assert.deepEqual([...readReleaseRule(changed).values], ['released'])
  assert.equal(documentReady('---\nready: released\n---\n', readReleaseRule(changed)), true)
  assert.equal(documentReady('---\nready: true\n---\n', readReleaseRule(changed)), false)
})

test('a rule that cannot be read throws, naming why, instead of defaulting', () => {
  assert.throws(() => readReleaseRule(''), /is empty/)
  assert.throws(() => readReleaseRule(null), /is empty/)
  assert.throws(() => readReleaseRule('SCHEDULE_DATES = []\n'), /unsupported release rule.*READY_LINE/)
  assert.throws(() => readReleaseRule('READY_LINE = re.compile(r"^ready\\s*:\\s*(\\S+)", re.M)\n'), /unsupported release rule.*READY_VALUES/)
})

// A generator that spells the rule any other way has changed the rule. tlda refuses it
// rather than interpreting it as if its own copy still agreed.
test('a changed rule is refused as unsupported, never read as the current one', () => {
  const real = course('bin/generate-index.py')
  const edit = (from, to) => { assert.ok(real.includes(from), `the course file still contains ${from}`); return real.replace(from, to) }
  const READY_LINE = 'READY_LINE = re.compile(r"^ready\\s*:\\s*(\\S+)", re.M)'
  const READY_VALUES = 'READY_VALUES = {"true", "yes", "on", "1"}'
  for (const [label, changed, pattern] of [
    ['a different key (approved)', edit(READY_LINE, 'READY_LINE = re.compile(r"^approved\\s*:\\s*(\\S+)", re.M)'), /READY_LINE/],
    ['a different flag on the pattern', edit(READY_LINE, 'READY_LINE = re.compile(r"^ready\\s*:\\s*(\\S+)")'), /READY_LINE/],
    ['single-quoted values', edit(READY_VALUES, "READY_VALUES = {'true', 'yes'}"), /READY_VALUES/],
    ['a list, not a set', edit(READY_VALUES, 'READY_VALUES = ["true", "yes"]'), /READY_VALUES/],
    ['a set() call', edit(READY_VALUES, 'READY_VALUES = set(["true"])'), /READY_VALUES/],
    ['values built by name', edit(READY_VALUES, 'READY_VALUES = {TRUE_WORD}'), /READY_VALUES/],
    ['an empty set', edit(READY_VALUES, 'READY_VALUES = {}'), /READY_VALUES/],
    ['a set spread over lines', edit(READY_VALUES, 'READY_VALUES = {\n    "true",\n}'), /READY_VALUES/],
    ['adjacent literals with no comma, which Python concatenates', edit(READY_VALUES, 'READY_VALUES = {"true""x"}'), /READY_VALUES/],
    ['literals separated by a space only', edit(READY_VALUES, 'READY_VALUES = {"true" "x"}'), /READY_VALUES/],
    ['a leading comma', edit(READY_VALUES, 'READY_VALUES = {, "true"}'), /READY_VALUES/],
    ['an escaped value', edit(READY_VALUES, 'READY_VALUES = {"tr\\u0075e"}'), /READY_VALUES/],
  ]) {
    assert.throws(() => readReleaseRule(changed), error => /unsupported release rule/.test(error.message) && pattern.test(error.message), label)
  }
  // A single trailing comma is part of the same literal and is allowed.
  assert.deepEqual([...readReleaseRule(edit(READY_VALUES, 'READY_VALUES = {"true", "yes",}')).values], ['true', 'yes'])
  // The values are taken as written: the course lowercases the document's value and not
  // its own set, so an uppercase entry can never match, here as in Python.
  const uppercase = readReleaseRule(edit(READY_VALUES, 'READY_VALUES = {"True"}'))
  assert.deepEqual([...uppercase.values], ['True'])
  assert.equal(documentReady('---\nready: true\n---\n', uppercase), false)
})

test("real course documents: ready is the document's own front matter, absent is not ready", () => {
  const rule = readReleaseRule(course('bin/generate-index.py'))
  assert.equal(documentReady(course('chapters/chapter-concentration.qmd'), rule), true)
  assert.equal(documentReady(course('chapters/chapter-mean-and-variance-of-an-average.qmd'), rule), true)
  assert.equal(documentReady(course('homework/homework-comparing-estimators.qmd'), rule), true)
  assert.equal(documentReady(course('chapters/chapter-bootstrap.qmd'), rule), false, 'no ready line')
  assert.equal(documentReady(course('chapters/chapter-sampling.qmd'), rule), false, 'no ready line')
})

test('document_ready edge cases, as the course reads them', () => {
  const rule = readReleaseRule(course('bin/generate-index.py'))
  const doc = frontMatter => `---\n${frontMatter}\n---\nbody\n`
  assert.equal(documentReady(doc('ready: "True"'), rule), true, 'quotes and case are ignored')
  assert.equal(documentReady(doc("ready: 'yes'"), rule), true)
  assert.equal(documentReady(doc('ready: false'), rule), false)
  assert.equal(documentReady(doc('ready: later'), rule), false)
  assert.equal(documentReady(doc('title: x'), rule), false)
  assert.equal(documentReady('ready: true\nno front matter delimiters\n', rule), false)
  assert.equal(documentReady('---\nready: true\n(never closed)\n', rule), false)
  assert.equal(documentReady('# ready: true\n', rule), false)
  assert.equal(documentReady(null, rule), false)
  assert.equal(documentReady(undefined, rule), false)
  // The word in the body is not the front matter.
  assert.equal(documentReady('---\ntitle: x\n---\nready: true\n', rule), false)
})

test("agrees with the course's own document_ready on every case", () => {
  const rule = readReleaseRule(course('bin/generate-index.py'))
  const cases = [
    course('chapters/chapter-concentration.qmd'), course('chapters/chapter-bootstrap.qmd'), course('homework/homework-comparing-estimators.qmd'),
    '---\nready: "True"\n---\n', "---\nready: 'yes'\n---\n", '---\nready: false\n---\n', '---\nready: on\n---\n', '---\nready:1\n---\n',
    '---\ntitle: x\nready:   true  \n---\n', '---\nready: true\n', 'ready: true\n', '---\nx: 1\n---\nready: true\n', '', '---\n---\n',
  ]
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("generate_index", sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
cases = json.load(sys.stdin)
print(json.dumps([module.document_ready("doc", lambda source: text) for text in cases]))
`
  const run = spawnSync('python3', ['-c', script, new URL('bin/generate-index.py', COURSE).pathname], { input: JSON.stringify(cases), encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(cases.map(text => documentReady(text, rule)), JSON.parse(run.stdout))
})

test('annotation: data by the set, structure by rule', () => {
  const items = [
    'index.qmd',
    'chapters/chapter-social-pressure-experiment.qmd',
    'homework/homework-setup.qmd',
    'part1-one-sample.qmd',
    'chapters/chapter-sampling.qmd',
    'chapters/chapter-future.qmd',
    'part1-empty.qmd',
    'chapters/chapter-also-future.qmd',
    'references.qmd',
  ]
  const levels = new Map([
    ['part1-one-sample.qmd', 'part'],
    ['part1-empty.qmd', 'part'],
  ])
  const released = new Set([
    'chapters/chapter-social-pressure-experiment.qmd',
    'homework/homework-setup.qmd',
    'chapters/chapter-sampling.qmd',
  ])
  const flags = annotateReleased(items, levels, released)
  assert.equal(flags.get('index.qmd'), true)
  assert.equal(flags.get('references.qmd'), true)
  assert.equal(flags.get('chapters/chapter-sampling.qmd'), true)
  assert.equal(flags.get('chapters/chapter-future.qmd'), false)
  // A part is released exactly when it heads a released member.
  assert.equal(flags.get('part1-one-sample.qmd'), true)
  assert.equal(flags.get('part1-empty.qmd'), false)
})
