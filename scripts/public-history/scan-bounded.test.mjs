// The history scanner on synthetic repositories, against the scanner it
// replaced (fixtures/scan-before-bounded-reading.py) as the counterfactual:
// - it holds one bounded blob at a time, not the whole history;
// - an excluded path's blob is never requested, nor any alias of it, even one
//   committed earlier under another path;
// - a foreign gitlink (a submodule entry naming another repository's commit)
//   is not requested as a blob.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SCAN = join(here, 'scan.py')
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env, maxBuffer: 1 << 26 }).trim()
const TOKEN = 'ghp' + '_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'

// The scanner as it was before the bounded reader (scan.py as of the
// tailnet-host class commit), kept as a fixture so the test needs no commit
// outside the history it lands in.
const OLD = join(here, 'fixtures', 'scan-before-bounded-reading.py')

function commit(repo, files, message) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', message)
  return git(repo, 'rev-parse', 'HEAD')
}

// getrusage's ru_maxrss is KiB on Linux and bytes on Darwin.
export function maxrssKiB(raw, platform) {
  return platform === 'darwin' ? raw / 1024 : raw
}

// Peak resident memory (KiB) of the scanner process, and its output.
function measured(scanner, args) {
  const probe = `import resource, subprocess, sys
p = subprocess.run(sys.argv[1:], capture_output=True, text=True)
sys.stdout.write(p.stdout); sys.stderr.write(p.stderr)
print(f'peak-maxrss\\t{sys.platform}\\t{resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss}', file=sys.stderr)
sys.exit(p.returncode)`
  const out = spawnSync('python3', ['-I', '-c', probe, 'python3', '-I', scanner, ...args], { encoding: 'utf8', env, maxBuffer: 1 << 26 })
  const [, platform, raw] = /peak-maxrss\t(\S+)\t(\d+)/.exec(out.stderr) || []
  return { ...out, peakKiB: maxrssKiB(Number(raw), platform) }
}

test('ru_maxrss is read as KiB on Linux and as bytes on Darwin', () => {
  assert.equal(maxrssKiB(22232, 'linux'), 22232)
  assert.equal(maxrssKiB(22232 * 1024, 'darwin'), 22232, 'a Darwin peak of 22,232 KiB is reported as 22,765,568 bytes')
  assert.ok(maxrssKiB(139208 * 1024, 'darwin') > 60 * 1024, 'the earlier scanner\'s Darwin peak still exceeds the history')
})

test('the scanner holds one bounded blob, not the whole history', () => {
  const repo = mkdtempSync(join(tmpdir(), 'scan-bounded-'))
  git(repo, 'init', '-q', '-b', 'main')
  // 30 distinct 2 MiB text files: 60 MiB of blobs.
  const files = {}
  for (let i = 0; i < 30; i++) files[`data/${i}.txt`] = `${i} `.repeat(1 << 20).slice(0, 2 << 20) + '\n'
  commit(repo, files, 'large history')
  const now = measured(SCAN, [join(repo, '.git'), '--history', 'main'])
  const before = measured(OLD, [join(repo, '.git'), '--history', 'main'])
  assert.equal(now.status, 0, now.stderr)
  assert.equal(before.status, 0, before.stderr)
  assert.ok(before.peakKiB > 60 * 1024, `counterfactual: the earlier scanner held the whole history (${before.peakKiB} KiB)`)
  assert.ok(now.peakKiB < 40 * 1024, `the scanner's peak stays near one blob: ${now.peakKiB} KiB, against ${before.peakKiB} KiB before`)
})

test('an excluded path, and an alias of its blob committed earlier, are never requested', () => {
  const repo = mkdtempSync(join(tmpdir(), 'scan-exclude-'))
  git(repo, 'init', '-q', '-b', 'main')
  const unread = `token: ${TOKEN}\n`
  // The same bytes first appear under an ordinary path, then under the excluded one.
  commit(repo, { 'notes/alias.md': unread, 'README.md': '# fixture\n' }, 'alias first')
  commit(repo, { 'templates/guide.md': unread }, 'the excluded path')
  commit(repo, { 'src/visible.md': `token: ${TOKEN}x\n` }, 'an ordinary flag')
  const blob = git(repo, 'rev-parse', 'HEAD:templates/guide.md')
  assert.equal(git(repo, 'rev-parse', 'HEAD:notes/alias.md'), blob, 'positive control: one blob under two paths')
  const args = [join(repo, '.git'), '--history', 'main', '--progress']
  const now = spawnSync('python3', ['-I', SCAN, ...args, '--exclude-path', 'templates/*'], { encoding: 'utf8', env })
  assert.equal(now.status, 0, now.stderr)
  assert.ok(!now.stderr.includes(blob), 'the blob is never requested, under either path')
  const paths = now.stdout.trim().split('\n').slice(1).map(line => line.split('\t')).filter(row => row[0] === 'credential').map(row => row[2])
  assert.deepEqual(paths, ['src/visible.md'], 'ordinary content is still scanned')
  // Counterfactuals: without the exclusion the blob is requested; the earlier scanner reads it and reports the alias.
  const unexcluded = spawnSync('python3', ['-I', SCAN, ...args], { encoding: 'utf8', env })
  assert.ok(unexcluded.stderr.includes(`scanning-blob\t${blob}\tnotes/alias.md`), 'without the exclusion, the alias is requested')
  const before = spawnSync('python3', ['-I', OLD, join(repo, '.git'), '--history', 'main'], { encoding: 'utf8', env })
  assert.ok(before.stdout.includes('\tnotes/alias.md\t'), 'the earlier scanner read the excluded bytes through the alias')
})

test('a foreign gitlink is not requested as a blob; the earlier scanner failed on it', () => {
  const repo = mkdtempSync(join(tmpdir(), 'scan-gitlink-'))
  git(repo, 'init', '-q', '-b', 'main')
  const base = commit(repo, { 'README.md': '# control\n' }, 'base')
  const foreignRepo = mkdtempSync(join(tmpdir(), 'scan-foreign-'))
  git(foreignRepo, 'init', '-q', '-b', 'main')
  const foreign = commit(foreignRepo, { 'external.txt': 'external\n' }, 'foreign')
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${foreign},external`)
  git(repo, 'update-ref', 'refs/heads/main', git(repo, 'commit-tree', git(repo, 'write-tree'), '-p', base, '-m', 'gitlink'))
  const now = spawnSync('python3', ['-I', SCAN, join(repo, '.git'), '--history', 'main', '--progress'], { encoding: 'utf8', env })
  assert.equal(now.status, 0, now.stderr)
  assert.ok(!now.stderr.includes(foreign), 'the foreign commit is never requested')
  const before = spawnSync('python3', ['-I', OLD, join(repo, '.git'), '--history', 'main'], { encoding: 'utf8', env })
  assert.notEqual(before.status, 0, 'counterfactual: the earlier scanner asked for the foreign object as a blob and failed')
})
