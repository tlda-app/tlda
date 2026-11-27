import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const cli = fileURLToPath(new URL('../cli/tlda.mjs', import.meta.url))
const label = 'com.tlda.fleet-daemon.testing'
const proposed = '/fixture/deploy/testing-current'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const declaration = root => [
  '# Keep the original comment and CRLF', 'environments:', '  default: testing', '  values:',
  '    testing:', "      database: 'https://example.invalid'", '      store: https://example.invalid',
  '      licenseKey: private-fixture-value', ...(root ? ['      runtimeRoot: ' + root] : []),
  '    sibling:', '      database: https://example.invalid', '      store: https://example.invalid', "      licenseKey: ''", '',
].join('\r\n')

function fixture(t, oldRoot) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'staged-daemon-plan-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = join(dir, 'config')
  const agents = join(dir, 'Library', 'LaunchAgents')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/supervisor-calls"\nexit 1\n', { mode: 0o700 })
  mkdirSync(config)
  mkdirSync(agents, { recursive: true })
  const daemon = join(config, 'daemon.yaml')
  const staged = join(dir, 'staged.yaml')
  const plist = join(agents, label + '.plist')
  writeFileSync(daemon, declaration(oldRoot), { mode: 0o600 })
  writeFileSync(staged, declaration(proposed), { mode: 0o600 })
  writeFileSync(plist, '<plist><dict><key>Label</key><string>' + label + '</string><key>WorkingDirectory</key><string>/fixture/installed</string></dict></plist>\n', { mode: 0o640 })
  function run(args, nodeOptions = []) {
    const p = spawnSync(process.execPath, [...nodeOptions, cli, 'config', 'apply', ...args], {
      cwd: dir, encoding: 'utf8', env: { HOME: dir, PATH: bin + ':' + dirname(process.execPath), TLDA_CONFIG_DIR: config },
    })
    return { status: p.status, output: p.stdout + p.stderr }
  }
  return { dir, config, daemon, staged, plist, run }
}

function inventory(directory) {
  return readdirSync(directory, { withFileTypes: true, recursive: true }).map(entry => {
    const file = join(entry.parentPath, entry.name)
    const st = lstatSync(file)
    return [file, st.mode, st.mtimeMs, st.isFile() ? digest(readFileSync(file)) : null]
  }).sort()
}

for (const oldRoot of [undefined, '/fixture/declared']) {
  test('CLI stages a pure runtime and rollback plan with old declaration ' + String(oldRoot), t => {
    const f = fixture(t, oldRoot)
    const before = inventory(f.dir)
    const result = f.run(['--only', label, '--from', f.staged, '--dry-run'])
    assert.equal(result.status, 0, result.output)
    assert.ok(result.output.includes('Current declaration: ' + (oldRoot || '(undeclared)')), result.output)
    assert.ok(result.output.includes('Installed WorkingDirectory: /fixture/installed'))
    assert.ok(result.output.includes('Planned WorkingDirectory: ' + proposed))
    assert.ok(result.output.includes(digest(readFileSync(f.daemon))))
    assert.ok(result.output.includes(digest(readFileSync(f.staged))))
    assert.ok(result.output.includes(digest(readFileSync(f.plist))))
    assert.doesNotMatch(result.output, /private-fixture-value/)
    assert.deepEqual(inventory(f.dir), before)
  })
}

test('CLI rejects other jobs, broader config edits and missing inputs without side effects', t => {
  const f = fixture(t)
  for (const only of ['fleet-daemon', label + '-other', 'com.tlda.fleet-daemon.sibling']) {
    const before = inventory(f.dir)
    const result = f.run(['--dry-run', '--only', only, '--from', f.staged])
    assert.notEqual(result.status, 0)
    assert.match(result.output, /exact daemon label/)
    assert.deepEqual(inventory(f.dir), before)
  }
  const cases = [
    [declaration(proposed).replace('private-fixture-value','new-private-value'), /only runtimeRoot/],
    [declaration('relative'), /absolute path/],
    [declaration(undefined), /runtimeRoot/],
    ['environments: [\n', /YAML/],
  ]
  for (const [text, reason] of cases) {
    writeFileSync(f.staged, text)
    const before = inventory(f.dir)
    const result = f.run(['--dry-run', '--only', label, '--from', f.staged])
    assert.notEqual(result.status, 0)
    assert.match(result.output, reason)
    assert.doesNotMatch(result.output, /private-fixture-value|new-private-value/)
    assert.deepEqual(inventory(f.dir), before)
  }
  const result = f.run(['--dry-run', '--only', label, '--from'])
  assert.notEqual(result.status, 0)
  assert.match(result.output, /--from requires/)
})

test('plain machine real CLI refuses the staged change before reading the candidate or writing', t => {
  const f = fixture(t)
  const before = inventory(f.dir)
  const result = f.run(['--only', label, '--from', join(f.dir,'does-not-exist')])
  assert.notEqual(result.status, 0)
  // No teaching windows are configured on a plain machine, so the guard admits
  // it; the staged apply refuses on its own rule, before reading or writing.
  assert.match(result.output, /teaching guard operation=config-apply .*allowed: not inside a teaching window/)
  assert.match(result.output, /Staged daemon apply is preview-only pending reviewed deployment provisioning/)
  assert.deepEqual(inventory(f.dir), before)
})

test('CLI refuses missing, linked or misidentified installed plists', t => {
  const f = fixture(t)
  rmSync(f.plist)
  const run = () => f.run(['--only', label, '--dry-run', '--from', f.staged])
  assert.notEqual(run().status, 0)
  symlinkSync(f.staged, f.plist)
  assert.notEqual(run().status, 0)
  rmSync(f.plist)
  writeFileSync(f.plist, '<plist><key>Label</key><string>other</string><key>WorkingDirectory</key><string>/other</string></plist>')
  const before = inventory(f.dir)
  const result = run()
  assert.notEqual(result.status, 0)
  assert.match(result.output, /matching Label and WorkingDirectory/)
  assert.deepEqual(inventory(f.dir), before)
})

test('CLI refuses a daemon-disabled environment or two environment names producing one plist label', t => {
  const f = fixture(t)
  for (const [change, env, only, reason] of [
    [text => text.replace('    testing:', '    testing:\n      fleetDaemon: false'), 'testing', label, /no daemon job/],
    [text => text.replaceAll('testing', 't-a').replace('    sibling:', '    t+a:'), 't-a', 'com.tlda.fleet-daemon.t-a', /Ambiguous daemon label/],
  ]) {
    writeFileSync(f.daemon, change(declaration(undefined)))
    writeFileSync(f.staged, change(declaration(proposed)))
    const path = join(dirname(f.plist), only + '.plist')
    writeFileSync(path, '<plist><key>Label</key><string>' + only + '</string><key>WorkingDirectory</key><string>/old</string></plist>')
    const before = inventory(f.dir)
    const result = f.run(['--only', only, '--from', f.staged, '--env', env, '--dry-run'])
    assert.notEqual(result.status, 0)
    assert.match(result.output, reason)
    assert.deepEqual(inventory(f.dir), before)
  }
})

async function preparedFiles(f) {
  const { planStagedDaemon, readStagedDaemonFile, stagedDaemonFileSteps } = await import('../cli/lib/config-apply-staged-daemon.mjs')
  const plan = planStagedDaemon({
    daemonFile: f.daemon, plistFile: f.plist, envName: 'testing', label,
    current: readStagedDaemonFile(f.daemon), installed: readStagedDaemonFile(f.plist), staged: readStagedDaemonFile(f.staged),
    renderPlist: (_config, root) => readFileSync(f.plist, 'utf8').replace('/fixture/installed', root),
  })
  const observe = () => plan.files.map(row => readStagedDaemonFile(row.path))
  const steps = options => stagedDaemonFileSteps(plan.files, observe(), options)
  const write = row => {
    writeFileSync(row.path, row.bytes)
    chmodSync(row.path, row.mode)
  }
  return { observe, steps, write, plan }
}

for (const oldRoot of [undefined, '/fixture/old']) {
  test('restore exact original bytes and modes after each failed stage for ' + String(oldRoot), async t => {
    const f = fixture(t, oldRoot)
    const { observe, steps, write } = await preparedFiles(f)
    const original = observe()
    for (const completed of [0, 1, 2]) {
      for (const row of steps().slice(0, completed)) write(row)
      if (completed > 0) assert.deepEqual(readFileSync(f.daemon), readFileSync(f.staged))
      const undo = steps({ rollbackAfter: completed })
      assert.deepEqual(undo.map(row => row.path), [f.daemon, f.plist].slice(0, completed).reverse())
      for (const row of undo) write(row)
      assert.deepEqual(observe(), original)
    }
  })
}

test('failed fake supervisor verification returns failure and restores the omitted declaration and both file preimages', async t => {
  const { transitionLaunchdJob } = await import('../cli/lib/config-apply-transition.mjs')
  const f = fixture(t)
  const { steps, write, observe } = await preparedFiles(f)
  const original = observe()
  const previous = { label, loaded: true }, next = { label, previous }
  const source = join(f.dir, 'source.md'), outbox = join(f.dir, 'outbox')
  writeFileSync(source, 'original draft')
  writeFileSync(outbox, 'queued input')
  let running = previous
  await assert.rejects(transitionLaunchdJob(next, 'update', {
    install: async job => {
      if (job === next) for (const row of steps()) write(row)
    },
    bootout: async () => { running = null },
    bootstrap: async job => { running = job },
    verify: async job => {
      assert.equal(running, job)
      if (job === next) {
        // Independent work arrives while the supervisor is awaiting readiness.
        writeFileSync(source, 'continued draft')
        writeFileSync(outbox, 'additional queued input')
        throw new Error('fixture: missing welcome')
      }
      assert.deepEqual(observe(), original)
    },
    beforeRollback: async () => { for (const row of steps({ rollbackAfter: 2 })) write(row) },
  }), /fixture: missing welcome/)
  assert.deepEqual(observe(), original)
  assert.equal(running, previous)
  assert.equal(readFileSync(source, 'utf8'), 'continued draft')
  assert.equal(readFileSync(outbox, 'utf8'), 'additional queued input')
})

test('reject changed bytes or permissions in either file before producing any forward or rollback step', async t => {
  for (const completed of [0, 1, 2]) {
    for (const target of ['daemon', 'plist']) {
      for (const drift of ['contents', 'mode']) {
        const f = fixture(t)
        const { steps, write, observe } = await preparedFiles(f)
        for (const row of steps().slice(0, completed)) write(row)
        if (drift === 'contents') writeFileSync(f[target], 'new owner edit\n')
        else chmodSync(f[target], 0o400)
        const edited = observe()
        assert.throws(() => steps({ rollbackAfter: completed }), /changed concurrently/)
        if (!completed) assert.throws(() => steps(), /changed concurrently/)
        assert.deepEqual(observe(), edited)
      }
    }
  }
})

test('CLI rejects malformed staging flags instead of falling through to legacy apply', t => {
  const f = fixture(t)
  const before = inventory(f.dir)
  for (const extra of [['--from=' + f.staged], ['--from', f.staged, '--from', f.daemon], ['--from', f.staged, '--only', label]]) {
    const result = f.run(['--dry-run', '--only', label, ...extra])
    assert.notEqual(result.status, 0, result.output)
    assert.match(result.output, /Use --from|single staged file/)
    assert.deepEqual(inventory(f.dir), before)
  }
})

test('rollback preconditions include unchanged files and repeated matching plans produce no writes', async t => {
  const f = fixture(t, proposed)
  const { steps, write, observe } = await preparedFiles(f)
  const before = observe()
  const forward = steps()
  assert.deepEqual(forward.map(row => row.path), [f.plist])
  write(forward[0])
  const undo = steps({ rollbackAfter: 1 })
  assert.deepEqual(undo.map(row => row.path), [f.plist])
  write(undo[0])
  assert.deepEqual(observe(), before)
  write(forward[0])
  const matching = await preparedFiles(f)
  assert.deepEqual(matching.steps(), [])
  assert.deepEqual(matching.steps({ rollbackAfter: 0 }), [])
  assert.throws(() => matching.steps({ rollbackAfter: 1 }), /transition position/)
  chmodSync(f.daemon, 0o400)
  assert.throws(() => steps({ rollbackAfter: 1 }), /changed concurrently/)
})

test('CLI rejects loss of owner comments or line endings outside the chosen field', t => {
  const f = fixture(t)
  for (const edited of [
    declaration(proposed).replace(/^#.*\r\n/, ''), declaration(proposed).replaceAll('\r\n', '\n'),
  ]) {
    writeFileSync(f.staged, edited)
    const before = inventory(f.dir)
    const result = f.run(['--dry-run','--only',label,'--from',f.staged])
    assert.notEqual(result.status, 0)
    assert.match(result.output, /only runtimeRoot/)
    assert.deepEqual(inventory(f.dir), before)
  }
})

test('CLI accepts a scoped insertion in a flow mapping and a quoted value replacement', t => {
  const f = fixture(t)
  const flow = '﻿environments: {default: testing, values: {testing: {database: "https://example.invalid", store: "https://example.invalid", licenseKey: ""}}}\r\n'
  for (const original of [flow, flow.replace('database:', 'runtimeRoot: "/previous", database:')]) {
    writeFileSync(f.daemon, original)
    writeFileSync(f.staged, flow.replace('database:', 'runtimeRoot: "' + proposed + '", database:'))
    const result = f.run(['--dry-run','--only',label,'--from',f.staged])
    assert.equal(result.status, 0, result.output)
    assert.ok(result.output.includes('Planned WorkingDirectory: ' + proposed))
  }
})

test('CLI rechecks independent expected baseline hashes, including unrelated installed plist edits', t => {
  const f = fixture(t)
  const args = ['--dry-run', '--only', label, '--from', f.staged]
  const oldDaemon = digest(readFileSync(f.daemon))
  const oldPlist = digest(readFileSync(f.plist))
  const pins = ['--expect-daemon', oldDaemon, '--expect-plist', oldPlist]
  assert.equal(f.run([...args, ...pins]).status, 0)
  for (const partial of [pins.slice(0, 2), pins.slice(2)]) {
    assert.match(f.run([...args, ...partial]).output, /both installed hashes/)
  }
  for (const file of [f.daemon, f.plist]) {
    const original = readFileSync(file)
    writeFileSync(file, Buffer.concat([original, Buffer.from('\n')]))
    const before = inventory(f.dir)
    const result = f.run([...args, ...pins])
    assert.notEqual(result.status, 0)
    assert.match(result.output, /both installed hashes/)
    assert.deepEqual(inventory(f.dir), before)
    writeFileSync(file, original)
  }
})

test('CLI detects owner edit between snapshot and output and leaves the new bytes in place', t => {
  const f = fixture(t)
  const preload = join(f.dir, 'fixture-edit.cjs')
  // Deterministic interleaving inside the disposable process. Keep both reads
  // in the CLI; inject only the independent owner's edit of this fixture file.
  writeFileSync(preload, [
    "const fs = require('node:fs')",
    "const { syncBuiltinESMExports } = require('node:module')",
    'const original = fs.openSync',
    'let reads = 0',
    'fs.openSync = function(file, flags, ...args) {',
    '  if (file === ' + JSON.stringify(f.plist) + " && typeof flags === 'number' && ++reads === 2) {",
    "    fs.appendFileSync(file, '<!-- owner edit -->')",
    '  }',
    '  return original.call(this, file, flags, ...args)',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n'))
  const before = readFileSync(f.plist, 'utf8')
  const result = f.run(['--dry-run', '--only', label, '--from', f.staged], ['--require', preload])
  assert.notEqual(result.status, 0)
  assert.match(result.output, /changed concurrently/)
  assert.doesNotMatch(result.output, /Planned SHA-256/)
  assert.equal(readFileSync(f.plist, 'utf8'), before + '<!-- owner edit -->')
  assert.equal(readFileSync(f.daemon, 'utf8'), declaration(undefined))
  assert.deepEqual(readdirSync(f.config), ['daemon.yaml'])
})

const authorityOnly = ['--only', 'air-daemon-authority']

test('ordinary apply refuses Air enrollment before any staged read, log, or job change', t => {
  const f = fixture(t)
  const before = inventory(f.dir)
  const result = f.run(authorityOnly)
  assert.notEqual(result.status, 0)
  assert.match(result.output, /unprivileged Darwin owner|fixed owner configuration/)
  assert.deepEqual(inventory(f.dir), before)
})

test('Air authority dry run requires the testing role and an unprivileged native owner', t => {
  const f = fixture(t)
  const before = inventory(f.dir)
  const wrong = f.run([...authorityOnly, '--dry-run', '--env', 'sibling'])
  assert.notEqual(wrong.status, 0)
  assert.match(wrong.output, /only the Air testing daemon/)
  const role = f.run([...authorityOnly, '--dry-run', '--env', 'testing'])
  assert.notEqual(role.status, 0)
  assert.match(role.output, /Darwin owner|fixed owner configuration/)
  assert.deepEqual(inventory(f.dir), before)
})

test('Air authority cannot be supplied a source, path, override or second role', t => {
  const f = fixture(t)
  const before = inventory(f.dir)
  for (const args of [
    [...authorityOnly, '--from', f.staged], [...authorityOnly, '--role-root', f.dir],
    [...authorityOnly, '--teaching-override'], [...authorityOnly, '--only', label],
    ['--only', 'imac-role', ...authorityOnly], ['--only=air-daemon-authority'],
  ]) {
    const result = f.run([...args, '--dry-run'])
    assert.notEqual(result.status, 0)
    assert.match(result.output, /accepts only --only air-daemon-authority/)
    assert.deepEqual(inventory(f.dir), before)
  }
})

const observerModule = new URL('./fixtures/air-authority/observer.mjs', import.meta.url).href
const observerPreload = 'data:text/javascript,' + encodeURIComponent('import {installFixture} from ' + JSON.stringify(observerModule) + ';installFixture()')

function airFixture(t, oldRoot = '/Users/skip/work/code/tlda') {
  const f = fixture(t)
  const runtime = '/Users/skip/work/deploy/testing-current'
  const stored = root => 'machineId: air\r\n' + declaration(root)
  writeFileSync(f.daemon, stored(oldRoot))
  writeFileSync(f.staged, stored(runtime))
  mkdirSync(join(f.dir, 'runtime/bin'), {recursive:true})
  writeFileSync(join(f.dir, 'runtime/bin/fleet-daemon.mjs'), '// inert')
  writeFileSync(f.plist, '<plist><dict><key>Label</key><string>'+label+'</string><key>ProgramArguments</key><array><string>/fixture/old</string></array>'+
    '<key>WorkingDirectory</key><string>/Users/skip/work/code/tlda</string><key>EnvironmentVariables</key><dict><key>TLDA_ENV</key><string>testing</string></dict></dict></plist>')
  const state = input => writeFileSync(join(f.dir, 'observations.json'), JSON.stringify(input))
  const stageArgs = () => ['--only', label, '--from', f.staged, '--expect-daemon', digest(readFileSync(f.daemon)), '--expect-plist', digest(readFileSync(f.plist))]
  const run = (args, writable = false) => f.run(args, [...(writable ? [] : ['--permission', '--allow-fs-read=*']), '--import', observerPreload])
  return {...f, state, stageArgs, run}
}

test('ordinary authority selector binds zero-arg prepare and apply, then inspects installed state', t => {
  const f = airFixture(t)
  for (const [input, preview, status, reason, called] of [
    [{}, false, 0, /authority installed and inspected; daemon unchanged/, 'apply only'],
    [{}, true, 0, /read-only authority plan/i, 'prepare only'],
    [{protected:true}, true, 1, /Teaching admission refused: fixture: protected teaching window/, 'prepare only'],
    [{identity:'mini'}, false, 1, /installed air machine declaration/, ''],
    [{machineId:null}, false, 1, /installed air machine declaration/, ''],
    [{machineId:'imac'}, false, 1, /installed air machine declaration/, ''],
    [{daemon:false}, false, 1, /testing daemon/, ''],
    [{euid:0}, false, 1, /unprivileged Darwin owner/, ''],
    [{manager:'Background'}, false, 1, /configuration is not applied/, ''],
    [{untrusted:true}, false, 1, /installer digest mismatch/, ''],
    [{installerError:true}, false, 1, /installer refused/, 'apply only'],
    [{noFiles:true}, false, 1, /Incomplete deployment authority receipt/, 'apply only'],
    [{partial:true}, false, 1, /installation incomplete/, 'apply only'],
    [{malformed:true}, false, 1, /Incomplete installed authority inspection/, 'apply only'],
    [{version:1}, false, 1, /protocol version 2/, 'apply only'],
    [{drift:true}, false, 1, /changed during inspection/, 'apply only'],
    [{wrongBytes:true}, false, 1, /Installed state differs/, 'apply only'],
    [{already:true}, false, 0, /authority already installed and inspected; unchanged/, 'apply only'],
  ]) {
    f.state(input)
    const before = inventory(f.dir)
    const result = f.run([...authorityOnly, ...(preview ? ['--dry-run'] : [])])
    assert.equal(result.status, status, result.output)
    assert.match(result.output, reason)
    if (called) assert.ok(result.output.includes('fixture: '+called), result.output)
    assert.equal(result.output.includes('fixture: apply only'), called === 'apply only')
    assert.equal(result.output.includes('fixture: prepare only'), called === 'prepare only')
    assert.doesNotMatch(result.output, /fixture: supervisor|ERR_ACCESS_DENIED/)
    if (status === 0 && !preview) assert.match(result.output,/evaluated installed v2 authority/)
    assert.deepEqual(inventory(f.dir), before)
  }
})

test('ordinary staged apply uses installed authority on first migration and rerun; no second restart', t => {
  const f = airFixture(t)
  f.state({needsInstall:true})
  const before = inventory(f.dir)
  const missing = f.run(f.stageArgs())
  assert.equal(missing.status, 1, missing.output)
  assert.match(missing.output, /installation incomplete/)
  assert.deepEqual(inventory(f.dir), before)
  const prepared = f.run([...authorityOnly, '--dry-run'])
  assert.equal(prepared.status, 0, prepared.output)
  assert.deepEqual(inventory(f.dir), before)
  const install = f.run(authorityOnly, true)
  assert.equal(install.status, 0, install.output)
  assert.match(install.output, /authority installed and inspected; daemon unchanged/)
  assert.doesNotMatch(install.output, /fixture: supervisor/)
  const one = f.run(f.stageArgs(), true)
  assert.equal(one.status, 0, one.output)
  assert.match(one.output, /Verified com.tlda.fleet-daemon.testing: pid 7002.*daemon welcome, 3 projects/)
  assert.ok(one.output.indexOf('evaluated installed v2 authority') < one.output.indexOf('supervisor bootout'))
  assert.doesNotMatch(one.output, /apply only|prepare only/)
  assert.deepEqual(readFileSync(f.daemon), readFileSync(f.staged))
  // Second subprocess observes the same already-supervised PID and its log.
  f.state({existingPid:7002, needsInstall:true})
  const two = f.run(f.stageArgs(), true)
  assert.equal(two.status, 0, two.output)
  assert.match(two.output,/evaluated installed v2 authority/)
  assert.doesNotMatch(two.output,/fixture: supervisor|apply only|prepare only/)
})

for (const [name, state, reason] of [
  ['restored previous HTTP 410 process', {noWelcome:true}, /previous files and supervision restored. Air enrollment failed/],
  ['teaching admission changes after stop', {protectedAfterStop:true}, /protected teaching window; previous files and supervision restored. Air enrollment failed/],
  ['bootstrap has no PID until kickstart', {delayedPid:true,noWelcome:true}, /previous files and supervision restored. Air enrollment failed/],
  ['KeepAlive replaces the initially started process', {replacedPid:true,noWelcome:true}, /previous files and supervision restored. Air enrollment failed/],
  ['previous process fails to start', {noWelcome:true,oldFails:true}, /previous files restored, previous supervision unverified: fixture: previous bootstrap refused/],
  ['concurrent owner edit', {concurrent:true}, /restoration incomplete or unverified: Concurrent change/],
]) {
  test('ordinary staged rollback with '+name, t => {
    const f = airFixture(t, null)
    f.state(state)
    const sources = ['source.tex','outbox'].map(name => join(f.dir,name))
    for (const path of sources) writeFileSync(path,'untouched')
    const original = [f.daemon,f.plist].map(path=>[readFileSync(path),lstatSync(path).mode])
    const result = f.run(f.stageArgs(), true)
    assert.notEqual(result.status, 0, result.output)
    assert.match(result.output,reason)
    if (state.noWelcome) assert.match(result.output,/has no daemon welcome/)
    if (state.concurrent) {
      assert.match(readFileSync(f.daemon,'utf8'),/# owner edit/)
      assert.deepEqual(readFileSync(join(f.daemon+'.air-apply-pending','swap')),original[0][0])
    } else {
      assert.deepEqual([f.daemon,f.plist].map(path=>[readFileSync(path),lstatSync(path).mode]), original)
    }
    for (const path of sources) assert.equal(readFileSync(path,'utf8'),'untouched')
  })
}

test('changing preimages, authority or role refuses before the first supervisor effect', t => {
  const f = airFixture(t)
  for (const [input, edit, why] of [
    [{protected:true}, a=>a, /protected teaching window/],
    [{partial:true}, a=>a, /installation incomplete/],
    [{}, a=>[...a,'--role-root','/fixture'], /requires only/],
    [{}, a=>a.slice(0,-2), /requires only/],
    [{}, a=>[...a.slice(0,-1),'0'.repeat(64)], /both installed hashes/],
    [{machineId:'mini'}, a=>a, /installed air machine declaration/],
    [{manager:'Background'}, a=>a, /configuration is not applied/],
    [{fileAcl:true}, a=>a, /one link and no ACL/],
    [{fileUid:0}, a=>a, /ordinary owner\/group/],
    [{fileLinks:2}, a=>a, /one link and no ACL/],
  ]) {
    f.state(input)
    const before = inventory(f.dir)
    const result = f.run(edit(f.stageArgs()))
    assert.notEqual(result.status,0,result.output)
    assert.match(result.output,why)
    assert.doesNotMatch(result.output,/fixture: supervisor|apply only|prepare only|ERR_ACCESS_DENIED/)
    assert.deepEqual(inventory(f.dir),before)
  }
})

test('an independently started Air job is preserved during failed activation', t => {
  const f = airFixture(t)
  f.state({independentStart:true})
  const original = readFileSync(f.daemon)
  const result = f.run(f.stageArgs(), true)
  assert.notEqual(result.status, 0, result.output)
  assert.match(result.output, /job was not registered by this invocation; preserved/)
  assert.equal((result.output.match(/fixture: supervisor bootout/g) || []).length, 1)
  assert.deepEqual(readFileSync(f.daemon), readFileSync(f.staged))
  assert.deepEqual(readFileSync(join(f.daemon+'.air-apply-pending','swap')), original)
})

test('an ACL-only edit to a displaced inode is retained after verification failure', t => {
  const f = airFixture(t)
  f.state({aclAfterStart:true})
  const original = readFileSync(f.daemon)
  const result = f.run(f.stageArgs(), true)
  assert.notEqual(result.status, 0, result.output)
  assert.match(result.output, /one link and no ACL/)
  assert.match(result.output, /restoration incomplete or unverified/)
  assert.deepEqual(readFileSync(join(f.daemon+'.air-apply-pending','swap')), original)
})

test('pinned module loads verified bytes, refusing a changed file, symlink, linked ancestor or non-file', async t => {
  const {importPinnedModule} = await import('../cli/lib/pinned-module.mjs')
  const f = fixture(t)
  const path = join(f.dir, 'program.mjs'), linked = join(f.dir,'link'), linkedDir = join(f.dir,'linked-dir')
  const source = 'export const origin=import.meta.url; export const result=()=>1'
  writeFileSync(path,source)
  const loaded = await importPinnedModule(path,digest(source))
  assert.match(loaded.origin,/^data:text\/javascript;base64,/)
  assert.equal(Buffer.from(loaded.origin.split(',')[1],'base64').toString(),source)
  writeFileSync(path,'throw Error("unverified source was executed")')
  assert.equal(loaded.result(),1)
  await assert.rejects(importPinnedModule(path,digest(source)),/SHA-256 mismatch/)
  symlinkSync(path,linked)
  symlinkSync(f.dir,linkedDir)
  await assert.rejects(importPinnedModule(linked,digest(source)),/non-symlink/)
  await assert.rejects(importPinnedModule(join(linkedDir,'program.mjs'),digest(source)),/non-symlink/)
  await assert.rejects(importPinnedModule(f.dir,digest(source)),/regular file/)
})

for (const [outcome, expectedFailure] of [
  ['legacy 410', /rollback failed: pid 71 has no daemon welcome/],
  ['previous process missing', /rollback failed: job is not loaded/],
  ['concurrent owner edit', /rollback failed: Daemon configuration or plist changed concurrently/],
]) {
  test('failed Air enrollment with ' + outcome, async t => {
    const { transitionLaunchdJob } = await import('../cli/lib/config-apply-transition.mjs')
    const { appliedJobState } = await import('../cli/lib/config-apply-verification.mjs')
    const f = fixture(t)
    const { observe, steps, write } = await preparedFiles(f)
    const original = observe()
    const previous = { label, root: '/fixture/installed', pid: 71, loaded: true }
    const next = { label, root: proposed, pid: 72, previous }
    let live = previous
    const verified = []
    await assert.rejects(transitionLaunchdJob(next, 'update', {
      install: async job => { if (job === next) for (const row of steps()) write(row) },
      bootout: async () => { live = null },
      bootstrap: async job => { if (job === next || outcome !== 'previous process missing') live = job },
      beforeRollback: async () => { for (const row of steps({ rollbackAfter: 2 })) write(row) },
      verify: async job => {
        verified.push(job)
        const script = join(job.root, 'bin/fleet-daemon.mjs')
        const result = appliedJobState({
          printed: live === job ? 'state = running\npid = ' + job.pid : null,
          definitionMatches: true, alive: live === job, daemon: true,
          script, command: 'node --import tsx ' + script, cwd: job.root, root: job.root,
          logText: 'fleet-daemon starting pid=' + job.pid + (job === previous ? '\nlegacy endpoint HTTP 410' : ''),
        })
        assert.equal(result.ready, false)
        if (job === next && outcome === 'concurrent owner edit') writeFileSync(f.daemon, 'owner edit\n')
        throw new Error(result.reason)
      },
    }), expectedFailure)
    if (outcome === 'concurrent owner edit') {
      assert.equal(readFileSync(f.daemon, 'utf8'), 'owner edit\n')
      assert.deepEqual(verified, [next])
    } else {
      assert.deepEqual(observe(), original)
      assert.deepEqual(verified, [next, previous])
    }
    assert.equal(live, outcome === 'legacy 410' ? previous : null)
  })
}
