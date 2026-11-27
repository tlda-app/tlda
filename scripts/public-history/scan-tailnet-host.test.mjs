// The tailnet-host class: a literal Tailscale host name in a commit is flagged
// with the stage tool's pattern; names under a placeholder tailnet are not, and
// the report never prints the name. Needs only git, not git-filter-repo.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCAN = join(dirname(fileURLToPath(import.meta.url)), 'scan.py')
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const SUFFIX = '.ts' + '.net'
// Assembled so this file carries no host name of its own.
const PLANTED = 'laptop.tail9f3a1c' + SUFFIX
const TAILNET_ONLY = 'tail9f3a1c' + SUFFIX
const PLACEHOLDERS = ['my-box.my-tailnet', 'tlda.example', 'pic.example-tailnet'].map(name => name + SUFFIX)

test('literal tailnet hosts are flagged, placeholders are not, and no name is printed', t => {
  const repo = mkdtempSync(join(tmpdir(), 'scan-tailnet-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim()
  git('init', '-q', '-b', 'main')
  mkdirSync(join(repo, 'docs'))
  writeFileSync(join(repo, 'docs/hosting.md'), [
    `Serve it at https://${PLACEHOLDERS[0]}/ and point the CLI there.`,
    `Other examples: ${PLACEHOLDERS[1]} and ${PLACEHOLDERS[2]}.`,
  ].join('\n') + '\n')
  writeFileSync(join(repo, 'server.yaml'), `store: https://${PLANTED.toUpperCase()}:443\nnote: the tailnet is ${TAILNET_ONLY}\n`)
  git('add', '-A')
  git('commit', '-q', '-m', 'hosts')

  const out = spawnSync('python3', ['-I', SCAN, join(repo, '.git'), '--history', 'main'], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  const rows = out.stdout.trim().split('\n').slice(1).map(line => line.split('\t'))
  assert.deepEqual(rows.filter(r => r[0] === 'tailnet-host').map(r => [r[2], r[3]]), [['server.yaml', '1'], ['server.yaml', '2']],
    'the planted host (any case) and a bare tailnet name are flagged; the placeholder tailnets are not')
  for (const name of [PLANTED, TAILNET_ONLY, ...PLACEHOLDERS]) assert.ok(!out.stdout.toLowerCase().includes(name), `the report carries ${name}`)
})
