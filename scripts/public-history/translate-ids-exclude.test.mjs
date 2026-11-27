// translate-ids.py --exclude-path on a synthetic repository: a matching
// path's blob is never read, nor the same blob under another path that comes
// earlier in the tree; ordinary files still have their ids translated. Every
// git invocation goes through a logging wrapper, so "never read" is measured
// as "no cat-file of that blob". The translator before the option is the
// counterfactual: it reads the blob.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const TRANSLATE = join(here, 'translate-ids.py')
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()

// The translator before --exclude-path, from this repository's history.
const OLD = join(mkdtempSync(join(tmpdir(), 'translate-old-')), 'translate-ids.py')
writeFileSync(OLD, execFileSync('git', ['-C', here, 'show', '427efa38f:scripts/public-history/translate-ids.py'], { encoding: 'utf8' }))

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'translate-exclude-'))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  const write = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text) }
  write('README.md', '# fixture\n')
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'base')
  const target = git(repo, 'rev-parse', 'HEAD')
  // A pre-filter id that the commit map sends to `target`.
  const old = 'deadbeef'.repeat(5)
  const unread = `see ${old.slice(0, 9)} in the template\n`
  write('a/alias.md', unread) // sorts before the excluded path; same bytes
  write('templates/guide.md', unread)
  write('src/visible.md', `fixed in ${old.slice(0, 10)}\n`)
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'content')
  const map = join(root, 'commit-map'); writeFileSync(map, `old new\n${old} ${target}\n`)
  const ids = join(root, 'source-ids'); writeFileSync(ids, `${old}\n`)
  // Every git process, logged with its arguments.
  const bin = join(root, 'bin'), log = join(root, 'git.log')
  mkdirSync(bin)
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  const blob = git(repo, 'rev-parse', 'HEAD:templates/guide.md')
  assert.equal(git(repo, 'rev-parse', 'HEAD:a/alias.md'), blob, 'positive control: one blob under two paths')
  const run = (script, extra = []) => {
    writeFileSync(log, '')
    const out = spawnSync('python3', ['-I', script, join(repo, '.git'), map, ids, '--dry-run', ...extra], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}` } })
    return { ...out, reads: readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('--git-dir') && line.includes(' cat-file ')) }
  }
  return { repo, blob, old, target, run }
}

test('an excluded path, and an earlier alias of its blob, are never read', () => {
  const f = fixture()
  const out = f.run(TRANSLATE, ['--exclude-path', 'templates/*'])
  assert.equal(out.status, 0, out.stderr)
  assert.ok(out.reads.length > 0, 'positive control: the wrapper sees the reads that do happen')
  assert.ok(!out.reads.some(line => line.includes(f.blob)), `the blob is never read: ${out.reads.join(' | ')}`)
  assert.ok(!/a\/alias\.md|templates\/guide\.md/.test(out.stdout), 'neither path is reported')
  // Counterfactuals: without the option, and with the translator before it, the blob is read.
  assert.ok(f.run(TRANSLATE).reads.some(line => line.includes(f.blob)), 'without --exclude-path the blob is read')
  const before = f.run(OLD)
  assert.equal(before.status, 0, before.stderr)
  assert.ok(before.reads.some(line => line.includes(f.blob)), 'the translator before the option reads it')
  assert.match(before.stdout, /\ta\/alias\.md\t/, 'and translates inside it')
})

test('ordinary files still have their ids translated', () => {
  const f = fixture()
  const out = f.run(TRANSLATE, ['--exclude-path', 'templates/*'])
  const rows = out.stdout.trim().split('\n').slice(1).map(line => line.split('\t'))
  assert.deepEqual(rows, [['rewrite', 'src/visible.md', '1', f.old.slice(0, 10), f.target.slice(0, 10)]])
  assert.match(out.stderr, /1 rewritten in 1 files; 0 unmapped; 0 ambiguous/)
})
