// The public-history tools on a synthetic repository only: filter-once applies
// the decided rules, scan flags the planted cases without printing them,
// ff-report tells a fast-forward from a rewrite, and the pre-push guard refuses
// pre-filter commits and unreviewed flags.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const FILTER = join(here, 'filter-once.sh'), SCAN = join(here, 'scan.py'), FF = join(here, 'ff-report.sh'), HOOKS = join(here, 'hooks')
const hasFilterRepo = spawnSync('sh', ['-c', 'command -v git-filter-repo'], { encoding: 'utf8' }).status === 0
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', env, ...opts })
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()

// Planted cases, assembled so this file does not itself carry them.
const NAME = 'Sk' + 'ip'
const RUDE = `// ${NAME}: "this is ${'fu' + 'cking'} broken"\n`
const PLAIN = `// ${NAME} said use the queue here\n`
const TOKEN = 'ghp' + '_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
const OLD_GUIDANCE = 'PLANTED-' + 'OLD-GUIDANCE'

function commit(repo, files, message) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', message)
  return git(repo, 'rev-parse', 'HEAD')
}

const root = mkdtempSync(join(tmpdir(), 'public-history-'))
const src = join(root, 'src')
mkdirSync(src)
git(src, 'init', '-q', '-b', 'main')
const c1 = commit(src, { 'AGENTS.md': `v1\n${OLD_GUIDANCE}\n`, 'README.md': '# fixture\n', 'src/a.js': 'export const a = 1\n', 'scratch/notes.md': 'working notes\n' }, 'start')
const c2 = commit(src, { 'TODO.md': 'todo\n', 'skip-pa-handoff.md': 'handoff\n', 'CLAUDE.md': 'claude v1\n', 'mcp-server/fleet-data/uploads/CLAUDE-1.md': 'claude v1\n' }, 'notes and guidance')
const c3 = commit(src, { 'src/b.js': RUDE, 'src/c.js': PLAIN, 'config/app.yaml': `token: ${TOKEN}\n` }, `follow-up to ${c1.slice(0, 9)}`)
const c4 = commit(src, { 'AGENTS.md': 'v2\n', 'CLAUDE.md': 'claude v2\n' }, 'guidance v2')
const agentsBlob = git(src, 'rev-parse', `${c4}:AGENTS.md`), claudeBlob = git(src, 'rev-parse', `${c4}:CLAUDE.md`)

test('filter-once, ff-report, scan and the guard on a synthetic history', { skip: !hasFilterRepo && 'git-filter-repo is not on PATH' }, async t => {
  // The first publication: filter at c4 and push it to an empty public repository.
  const work1 = join(root, 'w1')
  const f1 = run('sh', [FILTER, src, c4, work1, agentsBlob, claudeBlob])
  assert.equal(f1.status, 0, f1.stderr)
  const pub = join(root, 'public.git')
  git(root, 'init', '-q', '--bare', pub)
  git(join(work1, 'stage.git'), 'push', '-q', pub, 'main')

  // Later work, then the next filter of the same history.
  const c5 = commit(src, { 'src/d.js': `// see ${c3.slice(0, 10)}\n` }, `builds on ${c3.slice(0, 9)}`)
  const work2 = join(root, 'w2'), stage = join(work2, 'stage.git')
  const f2 = run('sh', [FILTER, src, c5, work2, agentsBlob, claudeBlob])
  assert.equal(f2.status, 0, f2.stderr)

  await t.test('the decided rules hold in every commit, and nothing else changed', () => {
    const paths = git(stage, 'log', '--format=', '--name-only', 'main').split('\n').filter(Boolean)
    for (const gone of ['scratch/notes.md', 'TODO.md', 'skip-pa-handoff.md']) assert.ok(!paths.includes(gone), `${gone} is in the filtered history`)
    assert.ok(git(src, 'log', '--format=%H', `-S${OLD_GUIDANCE}`, 'main'), 'positive control: the planted guidance line is in the source history')
    assert.equal(git(stage, 'log', '--format=%H', `-S${OLD_GUIDANCE}`, 'main'), '', 'the old guidance line is gone from every commit')
    for (const c of git(stage, 'rev-list', 'main').split('\n')) {
      const tree = git(stage, 'ls-tree', '-r', c)
      for (const line of tree.split('\n')) {
        const [meta, path] = line.split('\t')
        if (path === 'AGENTS.md') assert.equal(meta.split(' ')[2], agentsBlob, `AGENTS.md in ${c}`)
        if (path === 'CLAUDE.md' || /^mcp-server\/fleet-data\/uploads\/CLAUDE-[^/]*\.md$/.test(path)) assert.equal(meta.split(' ')[2], claudeBlob, `${path} in ${c}`)
      }
    }
    assert.equal(git(stage, 'rev-list', '--count', 'main'), git(src, 'rev-list', '--count', c5), 'no commit was pruned')
    const tip = tree => new Map(tree.split('\n').map(line => [line.split('\t')[1], line.split(' ')[2].split('\t')[0]]))
    const before = tip(git(src, 'ls-tree', '-r', c5)), after = tip(git(stage, 'ls-tree', '-r', 'main'))
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(p => before.get(p) !== after.get(p)).sort()
    assert.deepEqual(changed, ['TODO.md', 'mcp-server/fleet-data/uploads/CLAUDE-1.md', 'scratch/notes.md', 'skip-pa-handoff.md'])
    const image = old => readFileSync(join(stage, 'filter-repo', 'commit-map'), 'utf8').split('\n').find(line => line.startsWith(old))?.split(' ')[1]
    const message = git(stage, 'log', '-1', '--format=%s', image(c3))
    assert.equal(message, `follow-up to ${image(c1).slice(0, 9)}`, 'the abbreviated id in the message names the filtered commit')
    assert.equal(readFileSync(join(work2, 'old-commit-ids.txt'), 'utf8').trim().split('\n').length, 5)
  })

  await t.test('ff-report: the same choices fast-forward the public main, a different guidance choice does not', () => {
    git(stage, 'fetch', '-q', pub, '+main:refs/public/main')
    const same = run('sh', [FF, stage, 'main', 'refs/public/main', join(stage, 'filter-repo', 'commit-map'), c4])
    assert.equal(same.status, 0, same.stdout + same.stderr)
    assert.match(same.stdout, /equals public/)
    assert.match(same.stdout, /fast-forward: yes/)
    const work3 = join(root, 'w3'), other = join(work3, 'stage.git')
    assert.equal(run('sh', [FILTER, src, c5, work3, agentsBlob, git(src, 'rev-parse', `${c2}:CLAUDE.md`)]).status, 0)
    git(other, 'fetch', '-q', pub, '+main:refs/public/main')
    const differ = run('sh', [FF, other, 'main', 'refs/public/main'])
    assert.equal(differ.status, 1, differ.stdout)
    assert.match(differ.stdout, /fast-forward: no/)
  })

  await t.test('scan flags each planted class and prints none of the planted text', () => {
    const out = run('python3', ['-I', SCAN, stage, '--history', 'main', '--old-ids', join(work2, 'old-commit-ids.txt')])
    assert.equal(out.status, 0, out.stderr)
    const rows = out.stdout.trim().split('\n').slice(1).map(line => line.split('\t'))
    const byClass = cls => rows.filter(r => r[0] === cls).map(r => r[2])
    assert.deepEqual(byClass('quote'), ['src/b.js', 'src/c.js'])
    assert.deepEqual(byClass('rude-quote'), ['src/b.js'])
    assert.deepEqual(byClass('credential'), ['config/app.yaml'])
    assert.deepEqual(byClass('old-id'), ['src/d.js'], 'the message ids were rewritten; the id inside a file was not')
    for (const text of [TOKEN, 'broken', 'queue', c3.slice(0, 10)]) assert.ok(!out.stdout.includes(text), `the report carries ${text}`)
    const reviewed = join(root, 'all-reviewed.tsv')
    writeFileSync(reviewed, rows.map(r => `${r[4]}\truled on\n`).join(''))
    const quiet = run('python3', ['-I', SCAN, stage, '--history', 'main', '--old-ids', join(work2, 'old-commit-ids.txt'), '--reviewed', reviewed, '--fail-on-flags'])
    assert.equal(quiet.status, 0, quiet.stdout)
  })

  await t.test('the guard refuses an unreviewed flag, then accepts once it is reviewed', () => {
    git(stage, 'config', 'core.hooksPath', HOOKS)
    git(stage, 'config', 'publichistory.oldIds', join(work2, 'old-commit-ids.txt'))
    const refused = run('git', ['push', pub, 'main'], { cwd: stage })
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /public-history guard: refused refs\/heads\/main/)
    assert.match(refused.stderr, /old-id\thistory\tsrc\/d\.js\t1\t/)
    const fp = refused.stderr.match(/old-id\thistory\tsrc\/d\.js\t1\t([0-9a-f]{16})/)[1]
    const reviewed = join(root, 'reviewed.tsv')
    writeFileSync(reviewed, `${fp}\tthe reference is to a published commit; ruled fine\n`)
    git(stage, 'config', 'publichistory.reviewed', reviewed)
    const accepted = run('git', ['push', pub, 'main'], { cwd: stage })
    assert.equal(accepted.status, 0, accepted.stderr)
    assert.equal(git(pub, 'rev-parse', 'main'), git(stage, 'rev-parse', 'main'))
  })

  await t.test('the guard refuses pre-filter commits, and refuses when it cannot check', () => {
    const clone = join(root, 'unfiltered')
    git(root, 'clone', '-q', src, clone)
    git(clone, 'config', 'core.hooksPath', HOOKS)
    const unconfigured = run('git', ['push', pub, 'main:refs/heads/unfiltered'], { cwd: clone })
    assert.notEqual(unconfigured.status, 0)
    assert.match(unconfigured.stderr, /publichistory\.oldIds is 'unset'/)
    git(clone, 'config', 'publichistory.oldIds', join(work2, 'old-commit-ids.txt'))
    const refused = run('git', ['push', pub, 'main:refs/heads/unfiltered'], { cwd: clone })
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, new RegExp(`old-id\\tcommit\\t${c5}\\t0\\t`))
    assert.equal(run('git', ['rev-parse', '--verify', '-q', 'refs/heads/unfiltered'], { cwd: pub }).status, 1, 'nothing was pushed')
  })
})
