// The daemon's course-site post: one exact project, the `live` remote only,
// outside the fleet writer context, one at a time, reported as class-publish
// itself reported it. The child here is a stand-in bin/class-publish that
// records what it was given and prints what the real one prints.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCourseSitePost, postOutcome } from './course-site-post.mjs'

function fakeApp(script) {
  const root = mkdtempSync(join(tmpdir(), 'course-site-post-'))
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin/class-publish'), `#!/bin/sh
printf '%s\\n' "$@" > "${root}/args"
env > "${root}/env"
${script}
`)
  chmodSync(join(root, 'bin/class-publish'), 0o755)
  return root
}

async function settle(post, job) {
  for (let i = 0; i < 200; i++) {
    const row = post.status({ job })
    if (row.finishedAt) return row
    await new Promise(done => setTimeout(done, 20))
  }
  throw new Error('post did not finish')
}

const writerEnv = { ...process.env, FLEET_ID: 'fleet:agent', FLEET_NAME: 'agent', TMUX: '/tmp/tmux', TLDA_COURSE_REVIEW_READBACK: '7' }

test('it runs exactly class-publish live --refresh <project>, outside the writer context, and reports LIVE', async () => {
  const app = fakeApp(`echo "pushed decks/validity-dec01 via live to refs/heads/main; checking live…"
echo "waiting for the Pages deploy of abc1234 (3 changed file(s); up to 600 s)"
echo "CHANGED ROW: Dec 1: Why Was It So Hard to Prove Smoking Causes Cancer?"
echo "LIVE: abc1234 deployed and 1 page(s) serve the pushed content: https://example.github.io/static/book/decks/validity-dec01.html, run https://github.com/example/example.github.io/actions/runs/42"`)
  const post = createCourseSitePost({ appRoot: app, hasCheckout: name => name === 'validity-dec01', env: writerEnv })
  const { job } = post.start({ project: 'validity-dec01' })
  const row = await settle(post, job)
  assert.deepEqual(readFileSync(join(app, 'args'), 'utf8').trim().split('\n'), ['live', '--refresh', 'validity-dec01'])
  const env = readFileSync(join(app, 'env'), 'utf8')
  assert.doesNotMatch(env, /^(FLEET_ID|FLEET_NAME|TMUX|TLDA_COURSE_REVIEW_READBACK)=/m, 'the click is the approval, not an agent review')
  assert.equal(row.state, 'live')
  assert.deepEqual(row.pages, ['https://example.github.io/static/book/decks/validity-dec01.html'])
  assert.equal(row.runUrl, 'https://github.com/example/example.github.io/actions/runs/42')
  assert.deepEqual(row.rows, ['Dec 1: Why Was It So Hard to Prove Smoking Causes Cancer?'])
})

test('a failed deploy is NOT LIVE with its run; a refusal is failed with its reason', async () => {
  let post = createCourseSitePost({ appRoot: fakeApp(`echo "NOT LIVE: the Pages deploy for abc1234 ended \\"failure\\", run https://github.com/example/example.github.io/actions/runs/43"; exit 1`), hasCheckout: () => true })
  let row = await settle(post, post.start({ project: 'deck' }).job)
  assert.equal(row.state, 'not-live')
  assert.equal(row.runUrl, 'https://github.com/example/example.github.io/actions/runs/43')
  post = createCourseSitePost({ appRoot: fakeApp(`echo "class-publish: --refresh takes an exact project name, not a path" >&2; exit 1`), hasCheckout: () => true })
  row = await settle(post, post.start({ project: 'deck' }).job)
  assert.deepEqual([row.state, row.line], ['failed', 'class-publish: --refresh takes an exact project name, not a path'])
  post = createCourseSitePost({ appRoot: fakeApp('echo "The served build is already posted; no changes"'), hasCheckout: () => true })
  row = await settle(post, post.start({ project: 'deck' }).job)
  assert.equal(row.state, 'unchanged')
})

test('only one exact project this machine has a checkout for, one post at a time', async () => {
  const app = fakeApp('sleep 0.3; echo "LIVE: abc deployed, run https://github.com/e/e/actions/runs/1"')
  const post = createCourseSitePost({ appRoot: app, hasCheckout: name => name === 'deck' })
  for (const project of [undefined, '', '../deck', 'decks/deck', '.deck', 'deck --refresh-app-links', ['deck']]) {
    assert.throws(() => post.start({ project }), /one exact project name/, JSON.stringify(project))
  }
  assert.throws(() => post.start({ project: 'other' }), /no linked checkout on this machine/)
  const first = post.start({ project: 'deck' })
  const second = post.start({ project: 'deck' })
  assert.equal(second.job, first.job)
  assert.equal(second.alreadyRunning, true)
  assert.equal((await settle(post, first.job)).state, 'live')
  assert.throws(() => post.status({ job: 'nope' }), /no post nope/)
})

test('postOutcome never reads a push or a nonzero exit as LIVE', () => {
  assert.equal(postOutcome('LIVE: abc, run https://github.com/e/e/actions/runs/1\n', 1).state, 'failed')
  assert.equal(postOutcome('pushed x via live to refs/heads/main; checking live…\n', 0).state, 'unchanged')
  assert.equal(postOutcome('PUSHED, NOT CHECKED: abc went to /tmp/x.git\n', 0).state, 'pushed-unchecked')
})
