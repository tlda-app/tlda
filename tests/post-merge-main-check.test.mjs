import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

async function waitFor(check, message) {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, message)
    await delay(20)
  }
}

test('main checks survive command-group cleanup and coalesce at low priority', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'main hook '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scratch = join(root, 'scratch')
  const bin = join(root, 'bin')
  const hooks = join(root, '.git', 'hooks')
  const status = join(root, '.git', 'tlda-main-build-status')
  const rerun = status + '.rerun'
  const calls = join(scratch, 'calls')
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q', '--template=', '-b', 'main')
  git('config', 'core.hooksPath', hooks)
  git('config', 'user.name', 'Hook Test')
  git('config', 'user.email', 'test@example.invalid')
  for (const dir of [scratch, bin, hooks, join(root, 'node_modules', 'typescript')]) mkdirSync(dir, { recursive: true })
  copyFileSync(new URL('../bin/tlda-main-build-check.sh', import.meta.url), join(bin, 'tlda-main-build-check.sh'))
  const template = readFileSync(new URL('../bin/git-hooks/post-merge', import.meta.url), 'utf8')
  // A site-specific PATH in the installed hook must reach the detached compiler.
  const installed = join(hooks, 'post-merge')
  writeFileSync(installed, template.replace('#!/bin/sh\n', '#!/bin/sh\nexport PATH="$PWD/bin:$PATH"\n'), { mode: 0o755 })
  writeFileSync(join(bin, 'npx'), `#!/bin/sh
printf '%s|%s|%s\\n' "$PPID" "$(ps -o nice= -p $$)" "$*" >> "$TMPDIR/calls"
while [ ! -e "$TMPDIR/finish" ]; do
  [ -d "$TMPDIR" ] || exit 1
  sleep 0.05
done
`, { mode: 0o755 })

  function runHook() {
    // A pipe inherited by a background helper could stay open after Git exits
    // and delay the teardown until after the helper has detached.
    const caller = spawnSync('git', ['hook', 'run', 'post-merge', '--', '0'], {
      cwd: root, env: { ...process.env, TMPDIR: scratch }, detached: true, stdio: 'ignore', timeout: 5000,
    })
    // Model an executor tearing down its command group as soon as Git returns.
    if (caller.pid > 0) {
      try { process.kill(-caller.pid, 'SIGTERM') } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    assert.ifError(caller.error)
    assert.equal(caller.status, 0, 'Git must return while the compiler is still blocked')
  }

  git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'first')
  const first = git('rev-parse', '--short', 'HEAD')
  runHook()
  await waitFor(() => existsSync(calls), 'the compiler did not survive the invoking command')
  const worker = readFileSync(status + '.lock/pid', 'utf8').trim()
  git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'second')
  const middle = git('rev-parse', '--short', 'HEAD')
  runHook()
  await waitFor(() => existsSync(rerun), 'the second landing did not reach the running worker')
  // Keep the compiler blocked until a second pending request has touched the same flag.
  utimesSync(rerun, 1, 1)
  git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'third')
  const latest = git('rev-parse', '--short', 'HEAD')
  runHook()
  await waitFor(() => statSync(rerun).mtimeMs > 1000, 'the third landing did not reach the running worker')
  writeFileSync(join(scratch, 'finish'), '')
  await waitFor(() => existsSync(status) && !existsSync(status + '.lock'), 'the coalesced checks did not finish')
  assert.equal(readFileSync(status, 'utf8').split(' ').slice(0, 2).join(' '), 'ok ' + latest)
  const expectedNice = Number(execFileSync('nice', ['-n', '15', 'sh', '-c', 'ps -o nice= -p $$'], { encoding: 'utf8' }))
  const checks = readFileSync(calls, 'utf8').trim().split('\n').map(line => {
    const [pid, nice, args] = line.split('|')
    return { pid, nice: Number(nice), args }
  })
  const expected = { pid: worker, nice: expectedNice, args: '--no-install tsc -b' }
  assert.deepEqual(checks, [expected, expected])
  for (const sha of [first, latest]) assert.ok(existsSync(join(scratch, 'tlda-main-tsc-' + sha + '.log')))
  assert.equal(existsSync(join(scratch, 'tlda-main-tsc-' + middle + '.log')), false)
})
