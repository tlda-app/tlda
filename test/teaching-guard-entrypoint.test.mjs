import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const guard = join(root, 'shared/teaching-guard.mjs')
const runStdin = source => spawnSync(process.execPath, ['--input-type=module', '-', root], {
  cwd: root, encoding: 'utf8', input: source,
})

test('stdin may import the teaching module without treating the stdin marker as a file', () => {
  const result = runStdin(`
    const module = await import('./shared/teaching-guard.mjs');
    if (typeof module.requireTeachingOperation !== 'function') throw new Error('Missing teaching guard');
    console.log('Teaching exports loaded');
  `)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'Teaching exports loaded')
})

test('the real receiver stdin invocation can import its reader precondition helper', () => {
  const result = runStdin(`
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const module = await import(pathToFileURL(join(process.argv[2], 'cli/lib/config-apply-fly-readers.mjs')));
    if (typeof module.verifyFlyReaderPrecondition !== 'function') throw new Error('Missing receiver precondition');
    console.log('Receiver precondition loaded');
  `)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'Receiver precondition loaded')
})

for (const symlink of [false, true]) test(`direct teaching command still refuses missing authority${symlink ? ' through a symlink' : ''}`, t => {
  const scratch = mkdtempSync(join(tmpdir(), 'teaching-entrypoint-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const entry = symlink ? join(scratch, 'teaching-command.mjs') : guard
  if (symlink) symlinkSync(guard, entry)
  const result = spawnSync(process.execPath, [entry, 'config-apply'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, TLDA_CONFIG_DIR: scratch },
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /teaching guard operation=config-apply .*REFUSED/)
  assert.match(result.stderr, /explicit operations require/)
})
