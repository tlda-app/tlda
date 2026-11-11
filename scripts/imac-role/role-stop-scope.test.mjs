// role-stop.sh stops only its own role. It runs here as installed (in
// $ROLE/bin, with the real role-ports.sh functions) against real listeners,
// with the role's port lists pointed at free ports:
//   - an orphan of the role (no pidfile, working directory in the role's
//     checkout, on a role port) is stopped;
//   - a tlda-like server from the same checkout on a port that is not the
//     role's, and a shell whose command line names the server, are left alone;
//   - a process on a role port that the role did not start is left running,
//     and the stop fails naming it.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const here = import.meta.dirname
const NEED_LSOF = { skip: spawnSync('lsof', ['-v']).error ? 'needs lsof' : false }

async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

async function bound(port) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    if (spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']).status === 0) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`nothing listened on ${port} within 10s`)
}

// A listener that runs from `cwd` and carries `label` on its command line.
function listener(t, { cwd, port, label }) {
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${port}, '127.0.0.1'); setInterval(() => {}, 1e6)`, label], { cwd, stdio: 'ignore', detached: true })
  child.unref()
  t.after(() => { try { process.kill(child.pid, 'SIGKILL') } catch { /* gone */ } })
  return child.pid
}

function role(t, { appPorts, brokerPorts }) {
  const home = fs.mkdtempSync(join(tmpdir(), 'role-stop-scope-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'apps/tlda')
  for (const dir of ['bin', 'run', 'checkout/server']) fs.mkdirSync(join(root, dir), { recursive: true })
  fs.copyFileSync(join(here, 'role-stop.sh'), join(root, 'bin/role-stop.sh'))
  const ports = fs.readFileSync(join(here, 'role-ports.sh'), 'utf8')
  fs.writeFileSync(join(root, 'bin/role-ports.sh'), `${ports}\nROLE_APP_PORTS="${appPorts.join(' ')}"\nROLE_BROKER_PORTS="${brokerPorts.join(' ')}"\n`)
  return { home, root, checkout: join(root, 'checkout') }
}

// Called with a PATH that holds nothing, as a receiver or shell without
// /usr/sbin would be on macOS: role-stop must set its own, or lsof is not found
// and every port and ownership check is blind.
const stop = (r, args = []) => spawnSync('/bin/sh', [join(r.root, 'bin/role-stop.sh'), ...args], { encoding: 'utf8', timeout: 60_000, env: { PATH: '/nonexistent', HOME: join(r.home, 'elsewhere') } })

test('role-stop stops its own orphan and nothing else', NEED_LSOF, async t => {
  const [app, broker, other] = [await freePort(), await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const orphan = listener(t, { cwd: join(r.checkout, 'server'), port: app, label: 'role-orphan' })
  const sameCheckoutOtherPort = listener(t, { cwd: join(r.checkout, 'server'), port: other, label: 'unified-server.mjs --i-am-tlda-cli' })
  const shell = spawn('sh', ['-c', 'sleep 60; : unified-server.mjs --i-am-tlda-cli'], { stdio: 'ignore', detached: true })
  shell.unref()
  t.after(() => { try { process.kill(shell.pid, 'SIGKILL') } catch { /* gone */ } })
  await bound(app)
  await bound(other)

  const result = stop(r)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, new RegExp(`ports released \\(${app} ${broker}\\)`))
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(orphan), false, 'the role orphan on its port is stopped')
  assert.equal(alive(sameCheckoutOtherPort), true, 'a server from the same checkout on another port is left alone')
  assert.equal(alive(shell.pid), true, 'a shell naming the server is left alone')
})

test('a role port held by a process the role did not start is left running, and the stop fails naming it', NEED_LSOF, async t => {
  const [app, broker] = [await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const foreign = listener(t, { cwd: tmpdir(), port: app, label: 'foreign' })
  await bound(app)
  const result = stop(r)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /held by a process it did not start/)
  assert.equal(alive(foreign), true)
})

test('--keep-broker leaves both role brokers and their pidfiles held', NEED_LSOF, async t => {
  const [app, broker, previewBroker] = [await freePort(), await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker, previewBroker] })
  const appOrphan = listener(t, { cwd: r.checkout, port: app, label: 'app' })
  const brokerProcess = listener(t, { cwd: r.checkout, port: broker, label: 'broker' })
  const previewProcess = listener(t, { cwd: r.checkout, port: previewBroker, label: 'preview-broker' })
  await bound(app)
  await bound(broker)
  await bound(previewBroker)
  for (const [name, pid] of [['broker', brokerProcess], ['preview-broker', previewProcess]]) {
    fs.writeFileSync(join(r.root, 'run', `${name}.child.pid`), `${pid}\n${marker(pid)}\n`)
  }
  const result = stop(r, ['--keep-broker'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(appOrphan), false)
  assert.equal(alive(brokerProcess), true, 'the broker keeps running')
  assert.equal(alive(previewProcess), true, 'the preview broker keeps running')
  assert.equal(fs.existsSync(join(r.root, 'run/preview-broker.child.pid')), true)
})

// A process that is not listening, running from `cwd`.
function sleeper(t, cwd) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { cwd, stdio: 'ignore', detached: true })
  child.unref()
  t.after(() => { try { process.kill(child.pid, 'SIGKILL') } catch { /* gone */ } })
  return child.pid
}

// The start marker role-start.sh records: ps lstart, spaces collapsed.
const marker = pid => spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.replace(/\s+/g, ' ').trim()

test("a pidfile naming this role's live process stops it", NEED_LSOF, async t => {
  const [app, broker] = [await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const own = sleeper(t, r.checkout)
  await new Promise(resolve => setTimeout(resolve, 200))
  fs.writeFileSync(join(r.root, 'run/static.child.pid'), `${own}\n${marker(own)}\n`)
  const result = stop(r)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(own), false)
  assert.equal(fs.existsSync(join(r.root, 'run/static.child.pid')), false)
})

for (const [what, value, pattern] of [
  ['zero', '0', /holds '0', not a process id/],
  ['minus one', '-1', /holds '-1', not a process id/],
  ['garbage', 'not-a-pid', /holds 'not-a-pid', not a process id/],
  ['empty', '', /holds '', not a process id/],
]) {
  test(`a pidfile holding ${what} signals nothing and fails the stop`, NEED_LSOF, async t => {
    const [app, broker] = [await freePort(), await freePort()]
    const r = role(t, { appPorts: [app], brokerPorts: [broker] })
    const bystander = sleeper(t, r.checkout)
    fs.writeFileSync(join(r.root, 'run/testing.pid'), value)
    const result = stop(r)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, pattern)
    assert.equal(alive(bystander), true, 'a process of the role not named by any valid pidfile is untouched')
    assert.equal(alive(process.pid), true)
    assert.equal(fs.existsSync(join(r.root, 'run/testing.pid')), true, 'the pidfile is kept')
  })
}

test('a stale pidfile naming a live foreign process leaves it running and fails the stop', NEED_LSOF, async t => {
  const [app, broker] = [await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const foreign = sleeper(t, tmpdir())
  fs.writeFileSync(join(r.root, 'run/testing.child.pid'), `${foreign}\n${marker(foreign)}\n`)
  const result = stop(r)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, new RegExp(`names pid ${foreign}, which is not running from this role`))
  assert.equal(alive(foreign), true)
})

test('a pid reused by a newer process from the same checkout is left running: its start time is not the recorded one', NEED_LSOF, async t => {
  const [app, broker] = [await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const newer = sleeper(t, r.checkout)
  // The pidfile an earlier process left: the same pid, another start time.
  fs.writeFileSync(join(r.root, 'run/testing.child.pid'), `${newer}\nSun Jan  1 00:00:00 2023\n`)
  const result = stop(r)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, new RegExp(`names pid ${newer}, which started at '.+', not at the recorded 'Sun Jan 1 00:00:00 2023': a reused pid`))
  assert.equal(alive(newer), true)
})

test('a pidfile with no recorded start time is not trusted, even for a process of the role', NEED_LSOF, async t => {
  const [app, broker] = [await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const own = sleeper(t, r.checkout)
  fs.writeFileSync(join(r.root, 'run/testing.child.pid'), `${own}\n`)
  const result = stop(r)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /records no start time/)
  assert.equal(alive(own), true)
})

// The loop role-start runs, with a child that exits at once, as the tunnel
// child did while another process held its port: the child pidfile names a
// new short-lived pid every few milliseconds. Stopping it must not refuse a
// child that exited mid-check as foreign.
test('a crash-looping child does not fail the stop: its loop is stopped first, and a child gone mid-check is gone', NEED_LSOF, async t => {
  const [app, broker] = [await freePort(), await freePort()]
  const r = role(t, { appPorts: [app], brokerPorts: [broker] })
  const run = join(r.root, 'run')
  const loop = spawn('sh', ['-c', `while true; do sh -c 'sleep 0.02' & cp=$!; { echo $cp; ps -o lstart= -p $cp; } >'${run}/tunnel.child.pid'; wait $cp; done`], { cwd: r.checkout, stdio: 'ignore', detached: true })
  loop.unref()
  t.after(() => { try { process.kill(-loop.pid, 'SIGKILL') } catch { /* the stop already ended the loop */ } })
  await new Promise(resolve => setTimeout(resolve, 300))
  fs.writeFileSync(join(run, 'tunnel.pid'), `${loop.pid}\n${marker(loop.pid)}\n`)
  const result = stop(r)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(loop.pid), false, 'the loop is stopped')
  assert.equal(fs.existsSync(join(run, 'tunnel.child.pid')), false)
})

test('role-port listeners whose pidfiles were refused stay running through the port step; a true orphan is still stopped', NEED_LSOF, async t => {
  const [legacyPort, reusedPort, orphanPort, broker] = [await freePort(), await freePort(), await freePort(), await freePort()]
  const r = role(t, { appPorts: [legacyPort, reusedPort, orphanPort], brokerPorts: [broker] })
  const legacy = listener(t, { cwd: join(r.checkout, 'server'), port: legacyPort, label: 'legacy' })
  const reused = listener(t, { cwd: join(r.checkout, 'server'), port: reusedPort, label: 'reused' })
  const orphan = listener(t, { cwd: join(r.checkout, 'server'), port: orphanPort, label: 'orphan' })
  await Promise.all([bound(legacyPort), bound(reusedPort), bound(orphanPort)])
  fs.writeFileSync(join(r.root, 'run/testing.child.pid'), `${legacy}\n`)
  fs.writeFileSync(join(r.root, 'run/preview.child.pid'), `${reused}\nSun Jan  1 00:00:00 2023\n`)

  const result = stop(r)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(legacy), true, 'the legacy-pidfile listener on a role port keeps running')
  assert.equal(alive(reused), true, 'the mismatched-marker listener on a role port keeps running')
  assert.equal(alive(orphan), false, 'a listener no pidfile names is stopped as an orphan')
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, new RegExp(`names pid ${legacy} but records no start time`))
  assert.match(result.stderr, new RegExp(`names pid ${reused}, which started at .*a reused pid`))
  const summary = result.stderr.split('\n').find(line => line.includes('left running, as refused above:'))
  assert.deepEqual(summary.split('as refused above:')[1].trim().split(/\s+/).map(Number).sort(), [legacy, reused].sort())
  assert.equal(result.stderr.split('\n').filter(line => line.includes(`names pid ${legacy}`)).length, 1, 'each pidfile is reported once')
})

test('role-stop waits on and clears only its declared listener subset', NEED_LSOF, async t => {
  const [previewPort, testingPort, broker] = [await freePort(), await freePort(), await freePort()]
  const r = role(t, { appPorts: [previewPort, testingPort], brokerPorts: [broker] })
  // Declare the subset the way a split root does, and point the (fixture)
  // port mapping at this test's ports: preview owns the first only.
  fs.mkdirSync(join(r.root, 'config'), { recursive: true })
  fs.writeFileSync(join(r.root, 'config/imac.env'), 'IMAC_ROLE_LISTENERS=preview\n')
  fs.appendFileSync(join(r.root, 'bin/role-ports.sh'), `\nports_for_listeners() { echo ${previewPort}; }\nbroker_ports_for_listeners() { echo; }\n`)
  const mine = listener(t, { cwd: join(r.checkout, 'server'), port: previewPort, label: 'classroom-server.mjs' })
  const otherRoots = listener(t, { cwd: join(r.checkout, 'server'), port: testingPort, label: 'unified-server.mjs' })
  await bound(previewPort)
  await bound(testingPort)
  const result = stop(r)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  // The stop ran synchronously; give this process a turn to reap the child it
  // spawned before judging liveness by signal 0.
  for (const deadline = Date.now() + 5_000; alive(mine) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(alive(mine), false, 'this root\'s declared listener is stopped')
  assert.equal(alive(otherRoots), true, 'a listener outside the declared subset is neither waited on nor killed, even from the same checkout')
})

test('role-stop refuses an unknown listener in the declaration', NEED_LSOF, async t => {
  const r = role(t, { appPorts: [await freePort()], brokerPorts: [await freePort()] })
  fs.mkdirSync(join(r.root, 'config'), { recursive: true })
  fs.writeFileSync(join(r.root, 'config/imac.env'), 'IMAC_ROLE_LISTENERS=preview bogus\n')
  const result = stop(r)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /names unknown listener 'bogus'/)
})

// The PATH each role script runs its port checks under. macOS keeps lsof in
// /usr/sbin, so a PATH without it blinds every check while reading clean.
const rolePath = name => [...fs.readFileSync(join(here, name), 'utf8').matchAll(/^export PATH="(\$ROLE[^"]*)"$/gm)].map(m => m[1])

test('role-start, role-stop and role-broker-drain run under one PATH, and it includes /usr/sbin', () => {
  const paths = ['role-start.sh', 'role-stop.sh', 'role-broker-drain.sh'].map(name => [name, rolePath(name)])
  for (const [name, found] of paths) assert.equal(found.length, 1, `${name} exports exactly one role PATH: ${JSON.stringify(found)}`)
  assert.equal(new Set(paths.map(([, [p]]) => p)).size, 1, `one PATH: ${JSON.stringify(paths)}`)
  assert.ok(paths[0][1][0].split(':').includes('/usr/sbin'), paths[0][1][0])
})

test('role-ports.sh refuses, naming lsof and the PATH it searched, when lsof is not on PATH', () => {
  const source = PATH => spawnSync('/bin/sh', ['-c', `. "${join(here, 'role-ports.sh')}"; echo "sourced rc=$?"`], { encoding: 'utf8', env: { PATH } })
  const blind = source('/nonexistent')
  assert.match(blind.stderr, /lsof is not on PATH \(\/nonexistent\)/)
  assert.doesNotMatch(blind.stdout, /sourced rc=0/)
  // Positive control: with lsof on PATH the same file sources cleanly.
  const seeing = source(dirname(spawnSync('/bin/sh', ['-c', 'command -v lsof'], { encoding: 'utf8' }).stdout.trim()) + ':/usr/bin:/bin')
  assert.match(seeing.stdout, /sourced rc=0/, seeing.stderr)
})

// --keep-voice leaves the voice bridge running (its loop, its child and its
// port), so an ordinary app deploy no longer cuts off dictation; everything
// else of the role still stops. Without the flag the bridge stops as before.
test('--keep-voice leaves the voice bridge running and stops the rest', NEED_LSOF, async t => {
  const [app, voicePort, broker] = [await freePort(), await freePort(), await freePort()]
  const r = role(t, { appPorts: [app, voicePort], brokerPorts: [broker] })
  fs.appendFileSync(join(r.root, 'bin/role-ports.sh'), `\nports_for_listeners() { case "$1" in voice) echo ${voicePort} ;; esac; }\n`)
  const voice = listener(t, { cwd: r.root, port: voicePort, label: 'deepgram-sdk-bridge.mjs' })
  const orphan = listener(t, { cwd: join(r.checkout, 'server'), port: app, label: 'role-orphan' })
  await bound(voicePort)
  await bound(app)
  // The real role has a loop process and its child, each in its own pidfile.
  const loop = sleeper(t, r.root)
  await new Promise(resolve => setTimeout(resolve, 200))
  fs.writeFileSync(join(r.root, 'run/voice.pid'), `${loop}\n${marker(loop)}\n`)
  fs.writeFileSync(join(r.root, 'run/voice.child.pid'), `${voice}\n${marker(voice)}\n`)

  const kept = stop(r, ['--keep-voice'])
  assert.equal(kept.status, 0, kept.stdout + kept.stderr)
  assert.match(kept.stdout, /voice kept running/)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(voice), true, 'the bridge is still running')
  assert.equal(alive(loop), true, 'and so is its loop')
  assert.equal(alive(orphan), false, 'the rest of the role stopped')

  const stopped = stop(r)
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(alive(voice), false, 'a plain stop stops the bridge')
})

test('an unknown argument refuses rather than stopping everything', async t => {
  const r = role(t, { appPorts: [await freePort()], brokerPorts: [await freePort()] })
  const result = stop(r, ['--keep-everything'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unsupported argument --keep-everything/)
})
