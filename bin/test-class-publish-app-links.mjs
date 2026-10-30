// Exercise the real command against a disposable clone of a real publication.
// Usage: node bin/test-class-publish-app-links.mjs <course-checkout> <site-repo>
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appLinksSiteState, assertStagedAppLinks, preparePublishedAppLinks, stagePublishedAppLinks } from '../server/lib/published-app-links.mjs'

const [courseArg, siteArg, ...extra] = process.argv.slice(2)
assert.ok(courseArg && siteArg && !extra.length, 'supply the course checkout and real publication repository')
const bin = dirname(fileURLToPath(import.meta.url)), scratch = mkdtempSync(join(tmpdir(), 'app-links-command-'))
const course = join(scratch, 'work/course'), site = join(scratch, 'work/site'), tools = join(scratch, 'tools')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
let checks = 0
try {
  mkdirSync(join(course, '_projects/index'), { recursive: true }); mkdirSync(join(course, 'bin')); mkdirSync(tools)
  for (const name of ['publish-item.sh', 'resolve-publish-destination.py']) cpSync(join(resolve(courseArg), 'bin', name), join(course, 'bin', name))
  writeFileSync(join(tools, 'tlda'), '#!/bin/sh\n[ "$*" = "book path index" ] || exit 1\nprintf "%s\\n" "$TEST_BOUND_INDEX"\n', { mode: 0o755 })
  // No spec helper, source roots or renderer exist in this test course. The
  // isolated command must not need any of them to update issued App controls.
  git('clone', '--quiet', '--bare', '--shared', resolve(siteArg), join(scratch, 'destination.git'))
  git('clone', '--quiet', '--shared', join(scratch, 'destination.git'), site)
  git('-C', site, 'remote', 'rename', 'origin', 'review')
  const before = git('-C', site, 'rev-parse', 'HEAD')
  const env = { ...process.env, HOME: scratch, TEST_BOUND_INDEX: join(course, '_projects/index'),
    PATH: `${tools}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const command = (...args) => spawnSync('sh', [join(bin, 'class-publish'), ...args], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const pass = name => { checks++; console.log(`PASS ${name}`) }
  const refused = (args, pattern) => {
    const result = command(...args)
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, pattern)
    assert.equal(git('-C', site, 'rev-parse', 'HEAD'), before)
  }
  const dry = command('review', '--refresh-app-links', '--dry-run')
  assert.equal(dry.status, 0, dry.stdout + dry.stderr)
  assert.match(dry.stdout, /exact App-control\/shell diff only/)
  assert.equal(git('-C', site, 'status', '--porcelain'), '')
  pass('public CLI dry run computes exact scope without writes or course inputs')
  refused(['review', '--refresh-app-links', '--refresh', 'index'], /cannot be mixed/)
  refused(['review', '--refresh-app-links', 'static/book/index.html'], /individual projects and paths/)
  refused(['review', '--refresh-app-links', '--dry-run', '--stage-only'], /choose/)
  refused(['absent', '--refresh-app-links', '--stage-only'], /cannot resolve publication destination/)
  pass('public CLI rejects mixed scopes, arbitrary paths and unknown destination')
  writeFileSync(join(site, 'unrelated-untracked'), 'concurrent user work')
  refused(['review', '--refresh-app-links', '--stage-only'], /local changes/)
  rmSync(join(site, 'unrelated-untracked'))
  pass('dirty destination is refused without taking unrelated work')
  const plan = preparePublishedAppLinks(site, 'review')
  writeFileSync(join(site, 'toc.json'), readFileSync(join(site, 'toc.json'), 'utf8') + '\n')
  assert.throws(() => stagePublishedAppLinks(site, 'review', plan), /inputs changed/)
  git('-C', site, 'restore', '--', 'toc.json')
  git('-C', site, 'remote', 'set-url', '--push', 'review', join(scratch, 'other.git'))
  assert.throws(() => stagePublishedAppLinks(site, 'review', plan), /inputs changed/)
  git('-C', site, 'remote', 'set-url', '--push', 'review', join(scratch, 'destination.git'))
  pass('prepared transaction invalidates changed metadata and push URL')
  const staged = command('review', '--refresh-app-links', '--stage-only')
  assert.equal(staged.status, 0, staged.stdout + staged.stderr)
  assert.match(staged.stdout, /nothing committed or pushed/)
  assert.equal(git('-C', site, 'rev-parse', 'HEAD'), before)
  assert.equal(git('-C', join(scratch, 'destination.git'), 'rev-parse', 'HEAD'), before)
  const review = staged.stdout.match(/^App-link review checkout: (.+)$/m)?.[1]
  assert.ok(review, staged.stdout)
  assert.equal(git('-C', site, 'status', '--porcelain'), '')
  const reviewPlan = preparePublishedAppLinks(site, 'review')
  reviewPlan.before = { ...reviewPlan.before,
    branch: git('-C', review, 'symbolic-ref', 'HEAD') }
  const changed = git('-C', review, 'diff', '--cached', '--name-only').split('\n').filter(Boolean)
  assert.deepEqual(changed.sort(), [...plan.updates.keys()].sort())
  assertStagedAppLinks(review, 'review', reviewPlan)
  const block = /<!--tlda-file-app-switch-->[\s\S]*?<!--\/tlda-file-app-switch-->/g
  const marker = /<meta\b[^>]*\bname=["']tlda-app-reader["'][^>]*>/gi
  for (const file of changed) {
    const original = execFileSync('git', ['-C', review, 'show', `HEAD:${file}`], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8')
    const actual = readFileSync(join(review, file), 'utf8'), strip = file === 'app.html' ? marker : block
    assert.equal(actual.replace(strip, ''), original.replace(strip, ''), file)
  }
  pass(`real publication staged: ${changed.length} existing controls/shell only; every other tracked byte preserved`)
  writeFileSync(join(review, 'toc.json'), readFileSync(join(review, 'toc.json'), 'utf8') + '\n')
  assert.throws(() => assertStagedAppLinks(review, 'review', reviewPlan), /changed during App-link staging/)
  pass('post-staging concurrent metadata edit blocks publication')
  const remoteHead = git('-C', site, 'rev-parse', 'HEAD^')
  git('-C', join(scratch, 'destination.git'), 'update-ref', 'refs/heads/main', remoteHead, before)
  refused(['review', '--refresh-app-links', '--dry-run'], /destination has moved or differs/)
  refused(['review', '--refresh-app-links', '--stage-only'], /destination moved or differs/)
  pass('stale selected remote head is refused')
  console.log(`${checks} discriminating command/transaction checks passed; no public remote or source content touched`)
} finally { rmSync(scratch, { recursive: true, force: true }) }
