// Criterion 5: a real fleet-daemon boots with rereadNotice present AND absent.
// Sandboxed by TLDA_CONFIG_DIR + PROJECTS_DIR + a private tmux socket; the
// server URLs are unroutable (127.0.0.1:9), so the daemon comes up, listens on
// its sandbox socket, and retries its connection — which is "starts" without
// touching the live fleet. The negative control proves the rig can see config
// death: an actually-unknown key must fail fast with the allow-list error.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function writeDaemonYaml(dir, extra = '') {
  mkdirSync(join(dir, 'projects'), { recursive: true })
  writeFileSync(join(dir, 'daemon.yaml'), [
    'machineId: reread-boot-test',
    'statusScanSeconds: 60',
    `tmuxSocket: reread-boot-${process.pid}`,
    'environments:',
    '  default: test',
    '  values:',
    '    test:',
    '      database: http://127.0.0.1:9',
    '      store: http://127.0.0.1:9',
    '      licenseKey: ""',
    extra,
  ].join('\n'))
}

async function bootDaemon(dir) {
  const child = spawn(process.execPath, ['bin/fleet-daemon.mjs'], {
    cwd: ROOT,
    env: { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'test', PROJECTS_DIR: join(dir, 'projects') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return { child, log, listening: log.includes('local lifecycle rpc listening on') }
    if (log.includes('local lifecycle rpc listening on')) return { child, log, listening: true }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return { child, log, listening: log.includes('local lifecycle rpc listening on') }
}

async function stopDaemon(child) {
  if (child.exitCode !== null) return child.exitCode
  child.kill('SIGTERM')
  const deadline = Date.now() + 10_000
  while (child.exitCode === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  if (child.exitCode === null) child.kill('SIGKILL')
  return child.exitCode
}

test('daemon boots with rereadNotice present', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reread-boot-present-'))
  try {
    writeDaemonYaml(dir, [
      'rereadNotice:',
      '  text: "boot probe text"',
      '  surfaces: [chat, edit]',
      '  editExtensions: [qmd, md]',
      '',
    ].join('\n'))
    const { child, log, listening } = await bootDaemon(dir)
    try {
      assert.equal(listening, true, `daemon never listened with key present:\n${log.slice(-2000)}`)
      assert.ok(!log.includes('unknown key'), `allow-list rejection with key present:\n${log.slice(-2000)}`)
      assert.equal(child.exitCode, null, 'daemon exited instead of staying up')
    } finally {
      await stopDaemon(child)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('daemon boots with rereadNotice absent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reread-boot-absent-'))
  try {
    writeDaemonYaml(dir)
    const { child, log, listening } = await bootDaemon(dir)
    try {
      assert.equal(listening, true, `daemon never listened with key absent:\n${log.slice(-2000)}`)
      assert.equal(child.exitCode, null, 'daemon exited instead of staying up')
    } finally {
      await stopDaemon(child)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('negative control: an unknown key still fails fast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reread-boot-unknown-'))
  try {
    writeDaemonYaml(dir, 'definitelyNotAKey: 1\n')
    const started = Date.now()
    const { child, log, listening } = await bootDaemon(dir)
    try {
      assert.equal(listening, false, 'daemon with an unknown key must never listen')
      assert.notEqual(child.exitCode, null, 'daemon with an unknown key must exit')
      assert.ok(Date.now() - started < 30_000, 'unknown-key death must be fast, not a timeout')
      assert.match(log, /unknown key\(s\): definitelyNotAKey/, `wrong death:\n${log.slice(-2000)}`)
    } finally {
      await stopDaemon(child)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
