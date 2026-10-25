import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const cli = join(checkout, 'bin/rotate-role-log.mjs')

function temp(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'role-log-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('real role-log command preserves bytes despite a discard-oldest environment', t => {
  const root = temp(t)
  const file = join(root, 'service log')
  fs.writeFileSync(`${file}.1`, 'older evidence')
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(file, `generation ${i}\n${'x'.repeat(256)}`)
    const result = spawnSync(process.execPath, [cli, file], {
      env: { ...process.env, TLDA_LOG_MAX_BYTES: '128', TLDA_LOG_KEEP: '1' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
  }
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), 'older evidence')
  const archives = fs.readdirSync(root).filter(name => name.startsWith('service log.archive-'))
  assert.equal(archives.length, 6)
  const all = archives.map(name => fs.readFileSync(join(root, name), 'utf8')).join('')
  for (let i = 0; i < 6; i++) assert.ok(all.includes(`generation ${i}\n`))
})

test('real role-log command leaves small and disabled logs alone and reports an archive failure', t => {
  const root = temp(t)
  const file = join(root, 'small.log')
  fs.writeFileSync(file, 'small')
  for (const threshold of ['128', '0']) {
    const result = spawnSync(process.execPath, [cli, file], {
      env: { ...process.env, TLDA_LOG_MAX_BYTES: threshold }, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fs.readFileSync(file, 'utf8'), 'small')
    assert.deepEqual(fs.readdirSync(root), ['small.log'])
  }
  const directory = join(root, 'directory')
  fs.mkdirSync(directory)
  fs.writeFileSync(join(directory, 'evidence'), 'intact')
  const failed = spawnSync(process.execPath, [cli, directory], {
    env: { ...process.env, TLDA_LOG_MAX_BYTES: '1' }, encoding: 'utf8',
  })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /cannot archive .* before open/)
  assert.equal(fs.readFileSync(join(directory, 'evidence'), 'utf8'), 'intact')
})

test('actual launch function archives between children and records each real writer PID', { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'role-log-'))
  let shell
  t.after(async () => {
    if (shell) {
      try { process.kill(-shell.pid, 'SIGTERM') } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
      if (shell.exitCode === null && shell.signalCode === null) await once(shell, 'exit')
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (const dir of ['log', 'run', 'bin']) fs.mkdirSync(join(root, dir))
  fs.writeFileSync(join(root, 'bin/role-ports.sh'), 'wait_for_ports_free() { return 0; }\n')
  const file = join(root, 'log/probe.log')
  const oldBytes = Buffer.from('existing evidence\n'.repeat(40))
  fs.writeFileSync(file, oldBytes)
  const producer = join(root, 'producer.mjs')
  fs.writeFileSync(producer, "process.stdout.write('stdout '+process.pid+' '+ 'x'.repeat(256)+'\\n'); process.stderr.write('stderr '+process.pid+'\\n'); setTimeout(()=>process.exit(0),150);\n")
  const source = fs.readFileSync(join(checkout, 'scripts/imac-role/role-start.sh'), 'utf8')
  const launch = source.match(/^launch\(\) \{[\s\S]*?^\}/m)?.[0]
  assert.ok(launch, 'execute the real launcher, not a reimplementation')
  const script = `
ROLE='${root}'
CHECKOUT='${checkout}'
${launch}
launch probe probe "exec '${process.execPath}' '${producer}'" 0
wait "$(head -n 1 "$ROLE/run/probe.pid")"
`
  shell = spawn('sh', ['-c', script], {
    detached: true,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, TLDA_LOG_MAX_BYTES: '128', TLDA_LOG_KEEP: '1' },
    stdio: 'ignore',
  })
  async function writer(after = 0) {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const pidFile = join(root, 'run/probe.child.pid')
      if (fs.existsSync(pidFile) && fs.existsSync(file)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').split('\n')[0])
        const text = fs.readFileSync(file, 'utf8')
        if (pid && pid !== after && text.includes(`stderr ${pid}\n`)) return pid
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('launcher did not start a new writer with a matching listener PID file')
  }
  const firstPid = await writer()
  const secondPid = await writer(firstPid)
  assert.notEqual(firstPid, secondPid)
  const archives = fs.readdirSync(join(root, 'log')).filter(name => name.startsWith('probe.log.archive-'))
  assert.equal(archives.length, 2)
  const bytes = archives.map(name => fs.readFileSync(join(root, 'log', name)))
  assert.ok(bytes.some(buffer => buffer.equals(oldBytes)))
  assert.ok(bytes.some(buffer => buffer.includes(Buffer.from(`stdout ${firstPid} `)) && buffer.includes(Buffer.from(`stderr ${firstPid}\n`))))
  assert.ok(fs.readFileSync(file, 'utf8').includes(`stdout ${secondPid} `))
})

test('actual launcher still starts its real writer when the archive helper is missing', { timeout: 10000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'role-log-failure-'))
  let shell
  t.after(async () => {
    if (shell) {
      try { process.kill(-shell.pid, 'SIGTERM') } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
      if (shell.exitCode === null && shell.signalCode === null) await once(shell, 'exit')
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (const dir of ['log', 'run', 'bin']) fs.mkdirSync(join(root, dir))
  fs.writeFileSync(join(root, 'bin/role-ports.sh'), 'wait_for_ports_free() { return 0; }\n')
  const file = join(root, 'log/probe.log')
  const old = 'existing evidence\n'.repeat(40)
  fs.writeFileSync(file, old)
  const producer = join(root, 'producer.mjs')
  fs.writeFileSync(producer, "process.stdout.write('real writer '+process.pid+'\\n'); setInterval(()=>{},1000);\n")
  const source = fs.readFileSync(join(checkout, 'scripts/imac-role/role-start.sh'), 'utf8')
  const launch = source.match(/^launch\(\) \{[\s\S]*?^\}/m)?.[0]
  assert.ok(launch)
  shell = spawn('sh', ['-c', `
ROLE='${root}'
CHECKOUT='${root}/missing-checkout'
${launch}
launch probe probe "exec '${process.execPath}' '${producer}'" 0
wait "$(head -n 1 "$ROLE/run/probe.pid")"
`], {
    detached: true,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, TLDA_LOG_MAX_BYTES: '128' },
    stdio: 'ignore',
  })
  const deadline = Date.now() + 3000
  let pid = 0
  while (Date.now() < deadline) {
    const pidFile = join(root, 'run/probe.child.pid')
    if (fs.existsSync(pidFile)) {
      pid = Number(fs.readFileSync(pidFile, 'utf8').split('\n')[0])
      if (pid && fs.readFileSync(file, 'utf8').includes(`real writer ${pid}\n`)) break
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(pid, 'rotation failure must not block the service child')
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.startsWith(old), 'all prior bytes remain at the writable current path')
  assert.ok(text.includes(`real writer ${pid}\n`), 'PID file names the real child')
  assert.match(text, /Cannot find module.*rotate-role-log/)
  assert.match(text, /log archive failed; starting child with existing log/)
  assert.deepEqual(fs.readdirSync(join(root, 'log')), ['probe.log'])
})
