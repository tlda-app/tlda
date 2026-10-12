#!/usr/bin/env node
// Exercise POST against a disposable local Git remote, using a real app preview.
// No network remote, Pages upload, deployment, or rendered fixture is created.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { patchPublishedShellForDestination, previewManifest } from '../server/lib/publish-copy.mjs'

const args = process.argv.slice(2)
assert.equal(args.length, 4, 'usage: node bin/check-post-preview-local.mjs --from <normal-app-preview> --config-dir <sandbox-destination-config>')
assert.equal(args[0], '--from')
assert.equal(args[2], '--config-dir')
const source = resolve(args[1])
const configDir = resolve(args[3])
const root = mkdtempSync(join(tmpdir(), 'tlda-local-publication-'))
const checkout = join(root, 'checkout')
const remote = join(root, 'sandbox', 'publication.git')
const course = join(root, 'course-binding')
const prepared = join(root, 'prepared')
const expected = join(root, 'expected')
const script = join(dirname(fileURLToPath(import.meta.url)), 'post-preview.mjs')
const git = (cwd, ...argv) => execFileSync('git', ['-C', cwd, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const original = await previewManifest(source)
assert.ok(original.files.length)
const manifest = JSON.parse(readFileSync(join(source, 'document-manifest.json'), 'utf8'))
assert.ok(manifest.pages?.[0]?.file, 'Use the manifest produced by the normal app build')
mkdirSync(dirname(remote), { recursive: true })
execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'pipe' })
execFileSync('git', ['clone', remote, checkout], { stdio: 'pipe' })
git(checkout, 'config', 'user.name', 'Publication acceptance')
git(checkout, 'config', 'user.email', 'publication@example.invalid')
mkdirSync(join(checkout, '.github', 'workflows'), { recursive: true })
writeFileSync(join(checkout, '.github', 'workflows', 'publication.yml'), "env:\n  TLDA_PUBLICATION_REPOSITORY_INPUTS: '[\".nojekyll\"]'\n")
writeFileSync(join(checkout, '.nojekyll'), '')
cpSync(join(source, manifest.pages[0].file), join(checkout, 'retired-course-page.html'))
git(checkout, 'add', '--all')
git(checkout, 'commit', '-qm', 'Seed inactive publication destination')
git(checkout, 'push', 'origin', 'main')
writeFileSync(join(checkout, '.git', 'info', 'exclude'), 'local-cache/\n')
mkdirSync(join(checkout, 'local-cache'))
writeFileSync(join(checkout, 'local-cache', 'keep.txt'), 'ignored local state\n')
writeFileSync(join(checkout, 'local-note.txt'), 'untracked local state\n')
writeFileSync(join(checkout, '.nojekyll'), 'local repository input\n')
cpSync(source, expected, { recursive: true, dereference: true })
const config = await patchPublishedShellForDestination({ staging: expected, configDir })
mkdirSync(course)
writeFileSync(join(course, 'course-release.json'), JSON.stringify({ publication: {
  repository: 'sandbox/publication', workflow: '.github/workflows/publication.yml',
  url: `https://publication.example.invalid${config.basePath}`,
} }))
const expectedManifest = await previewManifest(expected)
const call = (label, flags = [], pass = true) => {
  const result = spawnSync(process.execPath, [script, '--from', source, '--checkout', checkout,
    '--course-dir', course, '--config-dir', configDir, ...flags], { encoding: 'utf8' })
  writeFileSync(join(root, `${label}.log`), result.stdout + result.stderr)
  assert.equal(result.status === 0, pass, `${label}: ${result.stdout}\n${result.stderr}`)
  return result.stdout + result.stderr
}
const before = git(checkout, 'status', '--porcelain')
call('check')
assert.equal(git(checkout, 'status', '--porcelain'), before, 'Check changed the destination')
call('wrong-root', ['--write', '--expected-root', '0'.repeat(64)], false)
assert.equal(git(checkout, 'status', '--porcelain'), before, 'Rejected root changed the destination')
const reviewed = ['--expected-root', original.rootSha256]
call('write', ['--write', ...reviewed])
const afterWrite = git(checkout, 'status', '--porcelain')
call('repeat-write', ['--write', ...reviewed])
assert.equal(git(checkout, 'status', '--porcelain'), afterWrite)
const hook = join(remote, 'hooks', 'pre-receive')
writeFileSync(hook, '#!/bin/sh\necho "Controlled inactive push refusal" >&2\nexit 1\n')
chmodSync(hook, 0o755)
const refused = call('refused-push', ['--push', ...reviewed], false)
assert.match(refused, /Controlled inactive push refusal/)
const pending = git(checkout, 'rev-parse', 'HEAD')
assert.notEqual(pending, git(remote, 'rev-parse', 'main'))
unlinkSync(hook)
call('retry-push', ['--push', ...reviewed])
assert.equal(git(remote, 'rev-parse', 'main'), pending)
assert.equal(git(checkout, 'rev-parse', 'HEAD'), pending, 'Retry created another commit')
assert.match(call('completion-repeat', ['--push', ...reviewed]), /unchanged; no push occurred/)
assert.equal(readFileSync(join(checkout, 'local-note.txt'), 'utf8'), 'untracked local state\n')
assert.equal(readFileSync(join(checkout, 'local-cache', 'keep.txt'), 'utf8'), 'ignored local state\n')
assert.equal(readFileSync(join(checkout, '.nojekyll'), 'utf8'), 'local repository input\n')
const publicPaths = git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')
  .filter(file => !file.startsWith('.github/') && file !== '.nojekyll')
assert.deepEqual(publicPaths.sort(), expectedManifest.files.map(file => file.path).sort())
for (const file of publicPaths) {
  const pushed = execFileSync('git', ['-C', remote, 'show', `main:${file}`], { maxBuffer: 256 * 1024 * 1024 })
  assert.deepEqual(pushed, readFileSync(join(expected, file)), `Pushed bytes differ: ${file}`)
}
// The retained downstream workflow's preparation algorithm, without its
// upload/deploy steps. Only tracked public bytes go to the upload directory.
mkdirSync(prepared)
for (const file of git(checkout, 'ls-files', '-z').split('\0').filter(Boolean)) {
  if (file === '.nojekyll' || file.startsWith('.github/')) continue
  mkdirSync(dirname(join(prepared, file)), { recursive: true })
  cpSync(join(checkout, file), join(prepared, file))
}
const preparedManifest = await previewManifest(prepared)
assert.equal(preparedManifest.rootSha256, expectedManifest.rootSha256)
assert.equal((await previewManifest(source)).rootSha256, original.rootSha256, 'Preview changed')
const result = { sourceRoot: original.rootSha256, destinationRoot: expectedManifest.rootSha256,
  preparedRoot: preparedManifest.rootSha256, files: publicPaths.length, commit: pending,
  checkWriteRepeat: true, refusedPushRetry: true, withdrawalAndLocalPreservation: true,
  exactPushedAndPreparedBytes: true, uploadedArtifactVerified: false, deployment: false,
  evidenceDirectory: root }
writeFileSync(join(root, 'evidence.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
