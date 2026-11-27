import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readStagedDaemonFile, stagedDaemonFileSteps } from './config-apply-staged-daemon.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const same = (a, b) => a.mode === b.mode && a.bytes.equals(b.bytes)

function checkAccessMetadata(path) {
  const entry = lstatSync(path)
  const acl = execFileSync('/bin/ls', ['-lde', path], {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8',
  })
  if (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== process.getuid()
      || entry.gid !== process.getgid() || entry.nlink !== 1 || /^\s*\d+:/m.test(acl)) {
    throw new Error(`Air file requires ordinary owner/group (uid ${process.getuid()}, gid ${process.getgid()}), one link and no ACL; ` +
      `observed uid ${entry.uid}, gid ${entry.gid}, links ${entry.nlink}, ACL entries ${acl.split('\n').filter(line => /^\s*\d+:/.test(line)).length} ` +
      `at ${new Date().toISOString()}; preserved: ${path}`)
  }
}

// Darwin's atomic exchange leaves the displaced inode at the private path.
// A writer racing the final precondition check cannot have its bytes unlinked.
function exchange(a, b) {
  const script = [
    'import ctypes, os, sys',
    'lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)',
    'if lib.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 2) != 0:',
    '    n = ctypes.get_errno(); raise OSError(n, os.strerror(n))',
  ].join('\n')
  execFileSync('/usr/bin/python3', ['-I', '-B', '-S', '-c', script, a, b], {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export async function transitionStagedAirDaemon(plan, supervisor) {
  const rows = plan.files.map(file => {
    const dir = file.path + '.air-apply-pending'
    return { ...file, dir, swap: join(dir, 'swap'), owned: false, staged: false, swapped: false }
  })
  const changed = rows.filter(row => !same(row.before, row.after))
  const observed = () => rows.map(row => { checkAccessMetadata(row.path); return readStagedDaemonFile(row.path) })
  const check = () => {
    const state = observed()
    for (const [i, row] of rows.entries()) {
      if (!same(state[i], row.swapped ? row.after : row.before)) throw new Error('Concurrent change to ' + row.path)
    }
  }
  const pending = rows.map(r => r.dir).join(', ')
  let stopAttempted = false, stopped = false, starting = false, retain = false
  try {
    // Fixed per-destination directories also exclude another invocation and
    // retain recoverable inodes if an operator process dies during staging.
    for (const row of rows) {
      mkdirSync(row.dir, { mode: 0o700 })
      row.owned = true
    }
    stagedDaemonFileSteps(rows, observed())
    if (!changed.length) {
      await supervisor.verifyCurrent()
      check()
      return
    }
    for (const row of changed) {
      const fd = openSync(row.swap, 'wx', 0o600)
      row.staged = true
      try {
        writeFileSync(fd, row.after.bytes)
        fchmodSync(fd, row.after.mode)
        fsyncSync(fd)
      } finally { closeSync(fd) }
    }
    await supervisor.admit()
    supervisor.checkPrevious()
    check()
    stopAttempted = true
    await supervisor.stop()
    stopped = true
    for (const row of changed) {
      check()
      exchange(row.path, row.swap)
      row.swapped = true
      checkAccessMetadata(row.swap)
      if (!same(readStagedDaemonFile(row.swap), row.before)) throw new Error('Preimage changed at replacement: ' + row.path)
    }
    await supervisor.admit()
    check()
    starting = true
    await supervisor.startCurrent()
    await supervisor.verifyCurrent()
    check()
    for (const row of changed) {
      checkAccessMetadata(row.swap)
      if (!same(readStagedDaemonFile(row.swap), row.before)) throw new Error('Prior file changed during verification: ' + row.path)
    }
  } catch (failure) {
    if (!stopped) {
      if (stopAttempted) { retain = true; throw new Error('Prior stop outcome unconfirmed; inspect ' + pending + '. ' + failure.message) }
      throw failure
    }
    let filesRestored = false
    try {
      if (starting) await supervisor.stopCurrent()
      check()
      for (const row of [...changed].reverse()) {
        if (!row.swapped) continue
        check()
        checkAccessMetadata(row.swap)
        if (!same(readStagedDaemonFile(row.swap), row.before)) throw new Error('Prior file changed at ' + row.swap)
        exchange(row.path, row.swap)
        row.swapped = false
        checkAccessMetadata(row.swap)
        if (!same(readStagedDaemonFile(row.swap), row.after)) throw new Error('Independent edit retained at ' + row.swap)
      }
      check()
      filesRestored = true
      // A refused cutover must still restore the already-running service.
      check()
      await supervisor.startPrevious()
      await supervisor.verifyPrevious()
      check()
    } catch (rollback) {
      retain = true
      if (filesRestored) {
        try { check() } catch { filesRestored = false }
      }
      const state = filesRestored ? 'previous files restored, previous supervision unverified' : 'restoration incomplete or unverified'
      throw new Error(failure.message + '; ' + state + ': ' + rollback.message + '. Inspect ' + pending)
    }
    throw new Error(failure.message + '; previous files and supervision restored. Air enrollment failed.')
  } finally {
    if (!retain) {
      for (const row of rows.filter(row => row.owned).reverse()) {
        if (row.staged) unlinkSync(row.swap)
        rmdirSync(row.dir)
      }
    }
  }
}

export function validateAirStagedPlan(plan, expectedDaemon, expectedPlist) {
  const root = '/Users/skip/work/deploy/testing-current'
  const paths = ['/Users/skip/.config/tlda/daemon.yaml', '/Users/skip/Library/LaunchAgents/com.tlda.fleet-daemon.testing.plist']
  if (plan.plannedRoot !== root || plan.files.length !== 2 || plan.files.some((row, i) => row.path !== paths[i])) {
    throw new Error('Expected only the fixed Air testing runtime, daemon config and plist')
  }
  if (paths.some(path => realpathSync(path) !== path)) throw new Error('Linked Air config or plist path')
  for (const path of paths) checkAccessMetadata(path)
  if (digest(plan.files[0].before.bytes) !== expectedDaemon || digest(plan.files[1].before.bytes) !== expectedPlist) {
    throw new Error('Air apply requires matching --expect-daemon and --expect-plist preimages')
  }
}
