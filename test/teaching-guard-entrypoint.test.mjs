import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

for (const symlink of [false, true]) test(`the direct teaching command reads quietWindows from server.yaml${symlink ? ' through a symlink' : ''}`, t => {
  const scratch = mkdtempSync(join(tmpdir(), 'teaching-entrypoint-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const entry = symlink ? join(scratch, 'teaching-command.mjs') : guard
  if (symlink) symlinkSync(guard, entry)
  const run = (...args) => spawnSync(process.execPath, [entry, 'config-apply', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, TLDA_CONFIG_DIR: scratch },
  })
  // No server.yaml, no managed runtime, no role checkout: nothing to refuse.
  let result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /quiet-window guard operation=config-apply .*allowed: not inside a quiet window/)
  // Every day, all day bar the last minute.
  writeFileSync(join(scratch, 'server.yaml'), 'quietWindows:\n  timeZone: UTC\n  windows:\n    - { days: [Sun, Mon, Tue, Wed, Thu, Fri, Sat], start: "00:00", end: "23:59" }\n')
  result = run()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /tlda config apply was refused: at \w{3} \d\d:\d\d \(UTC\), evaluated [\dT:.Z-]+, it is inside the quiet window/)
  result = run('--quiet-window-override')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /allowed by the quiet-window override/)
  // The older flags are gone, and refused by name before any check, inside a
  // window or not.
  for (const args of [['--teaching-override'], ['--teaching-message-id', '123'], ['--teaching-message-id=123']]) {
    result = run(...args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, new RegExp(`^${args[0].split('=')[0]} was removed; quiet windows take --quiet-window-override, with no message ID\\. Nothing was checked or changed\\.`))
    assert.doesNotMatch(result.stderr, /quiet-window guard operation=/, 'no check ran')
  }
  writeFileSync(join(scratch, 'server.yaml'), '')
  result = run('--teaching-override')
  assert.equal(result.status, 1, 'refused with no window too')
  assert.match(result.stderr, /--teaching-override was removed/)
})
