import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import vm from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('./role-deploy.mjs', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('role-deploy.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node)
  && ['stopGroups', 'abort', 'checkAbort'].includes(node.name.text)).map(node => node.getText(parsed)).join('\n')

function supervisor({ groups = [42], ps, kill }) {
  const messages = []
  const context = vm.createContext({
    childGroups: new Set(groups), rollingBack: false, abortReason: undefined,
    execFileSync: ps, process: { kill }, emit: message => messages.push(message),
  })
  vm.runInContext(functions, context)
  return { context, messages }
}

test('an exited group permits ordinary cancellation unwind, including other groups', () => {
  const signaled = []
  const { context, messages } = supervisor({ groups: [42, 43],
    ps: (_command, args) => args[1].includes('state=') ? '42 42 ZN\n99 43 S' : '42 1 42\n43 1 43',
    kill: pid => {
      signaled.push(pid)
      if (pid === -42) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    },
  })
  assert.doesNotThrow(() => context.abort('cancelled by SIGTERM'))
  assert.deepEqual(signaled, [-42, -43])
  assert.match(messages.join('\n'), /group 42 has no live members.*EPERM/)
  assert.throws(() => context.checkAbort(), /cancelled by SIGTERM/)
})

test('EPERM is not excused while any group member is alive or its state is unknown', () => {
  for (const members of ['42 42 S', '42 42 Z\n99 42 S', '42 42']) {
    const failure = Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    const { context } = supervisor({
      ps: (_command, args) => args[1].includes('state=') ? members : '42 1 42',
      kill: () => { throw failure },
    })
    assert.throws(() => context.abort('cancelled by SIGTERM'), error => error === failure)
  }
})

test('a vanished group is finished, but a failed observation or other kill error is not', () => {
  const { context } = supervisor({
    ps: (_command, args) => args[1].includes('state=') ? '' : '42 1 42',
    kill: () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }) },
  })
  assert.doesNotThrow(() => context.abort('cancelled by SIGTERM'))
  for (const code of ['EPERM', 'EINVAL']) {
    const failed = supervisor({
      ps: (_command, args) => {
        if (args[1].includes('state=')) throw new Error('ps unavailable')
        return '42 1 42'
      },
      kill: () => { throw Object.assign(new Error(`kill ${code}`), { code }) },
    })
    assert.throws(() => failed.context.abort('cancelled by SIGTERM'), code === 'EPERM' ? /ps unavailable/ : /kill EINVAL/)
  }
})

test('Darwin exited-child race does not throw out of the cancellation handler', { skip: process.platform !== 'darwin' }, async t => {
  const child = spawn('/usr/bin/true', [], { detached: true, stdio: 'ignore' })
  assert.ok(child.pid > 1)
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
        if (!['ESRCH', 'EPERM'].includes(error.code)) throw error
      }
    }
    await closed
  })
  // Keep the parent event loop from reaping the child until the signal races
  // its completed exit, as synchronous ps does in the receiver's handler.
  const until = Date.now() + 2000
  let rows
  do {
    rows = execFileSync('ps', ['-Ao', 'pid=,pgid=,state='], { encoding: 'utf8' }).trim().split('\n')
      .map(line => line.trim().split(/\s+/)).filter(([pid]) => Number(pid) === child.pid)
  } while (!rows.some(([, , state]) => state.startsWith('Z')) && Date.now() < until)
  assert.ok(rows.some(([, , state]) => state.startsWith('Z')), 'the owned child reached the exited-but-unreaped boundary')
  assert.throws(() => process.kill(-child.pid, 'SIGKILL'), { code: 'EPERM' }, 'positive control exercises the OS refusal')
  const { context, messages } = supervisor({ groups: [child.pid], ps: execFileSync, kill: process.kill.bind(process) })
  assert.doesNotThrow(() => context.abort('cancelled by SIGTERM'))
  assert.deepEqual(await closed, { code: 0, signal: null })
  assert.throws(() => context.checkAbort(), /cancelled by SIGTERM/)
  assert.match(messages.join('\n'), /has no live members.*EPERM/)
})
