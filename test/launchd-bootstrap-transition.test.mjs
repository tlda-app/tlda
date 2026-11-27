import test from 'node:test'
import assert from 'node:assert/strict'
import {bootstrapLaunchdJob, waitForLaunchdRemoval} from '../cli/lib/launchd-supervision.mjs'
import {transitionLaunchdJob} from '../cli/lib/config-apply-transition.mjs'

test('bootstrap waits through transient EIO instead of exhausting retries at the same instant', async () => {
  let time = 0, attempts = 0, kicks = 0
  await bootstrapLaunchdJob({
    plist: '/example/daemon.plist', label: 'example.daemon', domain: 'gui/501',
    timeoutMs: 2000, retryIntervalMs: 250, now: () => time, sleep: async ms => {time += ms},
    runLaunchctl: async args => {
      if (args[0] === 'bootstrap') {
        attempts++
        if (time < 750) throw new Error('Bootstrap failed: 5: Input/output error')
      } else if (args[0] === 'kickstart') kicks++
    },
  })
  assert.equal(time, 750)
  assert.equal(attempts, 4)
  assert.equal(kicks, 1)
})

test('permanent bootstrap EIO has a deadline and never reports a kickstart', async () => {
  let time = 0, kicks = 0
  await assert.rejects(bootstrapLaunchdJob({
    plist: '/example/daemon.plist', label: 'example.daemon', domain: 'gui/501',
    timeoutMs: 500, retryIntervalMs: 250, now: () => time, sleep: async ms => {time += ms},
    runLaunchctl: async args => {
      if (args[0] === 'kickstart') kicks++
      throw new Error('Bootstrap failed: 5: Input/output error')
    },
  }), /500ms/)
  assert.equal(time, 500)
  assert.equal(kicks, 0)
})

test('teardown waits for both the removed definition and the old process to leave', async () => {
  let time = 0
  await waitForLaunchdRemoval({target: 'gui/501/example.daemon', previousPid: 1234,
    now: () => time, sleep: async ms => {time += ms}, pollMs: 250,
    readState: async () => ({loaded: time < 250, state: 'exiting'}),
    isPidAlive: () => time < 500,
  })
  assert.equal(time, 500)
})

test('teardown has a deadline if the previous job never exits', async () => {
  let time = 0
  await assert.rejects(waitForLaunchdRemoval({target: 'gui/501/example.daemon', previousPid: 1234,
    timeoutMs: 500, now: () => time, sleep: async ms => {time += ms}, pollMs: 250,
    readState: async () => ({loaded: false}), isPidAlive: () => true,
  }), /teardown incomplete after 500ms.*alive=true/)
})

test('a failed target bootstrap restores the declaration before bounded old-job recovery', async () => {
  let time = 0, declaration = 'new', verified = false
  const previous = {label: 'example.daemon', content: 'old', loaded: true}
  const job = {label: previous.label, content: 'new', previous}
  await assert.rejects(transitionLaunchdJob(job, 'update', {
    install: async () => {}, remove: async () => {}, bootout: async () => {},
    beforeRollback: async () => {declaration = 'old'},
    bootstrap: async current => bootstrapLaunchdJob({
      plist: current.content, label: current.label, domain: 'gui/501', timeoutMs: 500,
      retryIntervalMs: 250, now: () => time, sleep: async ms => {time += ms},
      runLaunchctl: async args => {
        if (args[0] !== 'bootstrap') return
        if (current === previous) assert.equal(declaration, 'old')
        if (current === job || time < 750) throw new Error('Bootstrap failed: 5: Input/output error')
      },
    }),
    verify: async current => {assert.equal(current, previous); verified = true},
  }), /bootstrap.*failed after 500ms/)
  assert.equal(time, 750)
  assert.equal(verified, true)
})

test('non-EIO bootstrap failures are not retried', async () => {
  let attempts = 0
  await assert.rejects(bootstrapLaunchdJob({plist: '/example/daemon.plist', label: 'example.daemon', domain: 'gui/501',
    runLaunchctl: async () => {attempts++; throw new Error('Operation not permitted')},
  }), /Operation not permitted/)
  assert.equal(attempts, 1)
})

test('strict registration does not adopt an already loaded job or claim its bootstrap', async () => {
  for (const strict of [false, true]) {
    let kicked = false, registered = false
    const operation = bootstrapLaunchdJob({plist:'/example/daemon.plist',label:'example.daemon',domain:'gui/501',
      rejectAlreadyLoaded:strict,onBootstrapped:()=>{registered=true},
      runLaunchctl:async args=>{if(args[0]==='bootstrap')throw Error('errno=37');kicked=true},
    })
    if (strict) await assert.rejects(operation,/loaded independently/)
    else await operation
    assert.equal(registered,false)
    assert.equal(kicked,!strict)
  }
})

test('a successful registration is recorded before a failing kickstart', async () => {
  let registered = false
  await assert.rejects(bootstrapLaunchdJob({plist:'/example/daemon.plist',label:'example.daemon',domain:'gui/501',
    onBootstrapped:()=>{registered=true},
    runLaunchctl:async args=>{if(args[0]==='kickstart'){assert.equal(registered,true);throw Error('kickstart failed')}},
  }),/kickstart failed/)
  assert.equal(registered,true)
})
