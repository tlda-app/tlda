import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createVoiceBackendProbe } from '../src/voiceBackendProbe.ts'

const answer = () => new Response(JSON.stringify({ backends: [{ value: 'deepgram-sdk', label: 'Deepgram', available: true }] }))
async function until(condition: () => boolean) {
  const deadline = Date.now() + 1000
  while (!condition() && Date.now() < deadline) await delay(2)
  assert.ok(condition(), 'probe did not settle before the test deadline')
}

test('a failed initial request retries and discovers Deepgram without remounting', async t => {
  let requests = 0, errors = 0
  const answers: string[] = []
  const probe = createVoiceBackendProbe({
    retryMs: 2,
    fetchImpl: async () => ++requests === 1 ? new Response('', { status: 503 }) : answer(),
    onError: () => { errors++ },
    onBackends: backends => { answers.push(backends[0].value) },
  })
  t.after(() => probe.dispose())
  await probe.refresh()
  await until(() => answers.length === 1)
  assert.equal(errors, 1)
  assert.equal(requests, 2)
  assert.deepEqual(answers, ['deepgram-sdk'])
  await delay(10)
  assert.equal(requests, 2, 'success does not leave a polling loop running')
})

test('a hung request times out and the retry can complete', async t => {
  let requests = 0, errors = 0, answers = 0
  const probe = createVoiceBackendProbe({
    retryMs: 2, timeoutMs: 5,
    fetchImpl: async (_url, options) => {
      if (++requests > 1) return answer()
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    },
    onError: () => { errors++ },
    onBackends: () => { answers++ },
  })
  t.after(() => probe.dispose())
  await probe.refresh()
  await until(() => answers === 1)
  assert.equal(errors, 1)
  assert.equal(requests, 2)
})

test('open and reconnect refreshes coalesce while a request is pending', async t => {
  let requests = 0, answers = 0
  let resolveRequest!: (response: Response) => void
  const response = new Promise<Response>(resolve => { resolveRequest = resolve })
  const probe = createVoiceBackendProbe({
    fetchImpl: async () => ++requests === 1 ? response : answer(),
    onError: () => assert.fail('unexpected discovery failure'),
    onBackends: () => { answers++ },
  })
  t.after(() => probe.dispose())
  const first = probe.refresh()
  await probe.refresh()
  assert.equal(requests, 1)
  resolveRequest(answer())
  await first
  assert.equal(answers, 1)
  await probe.refresh()
  assert.equal(requests, 2, 'a later open or reconnect can make a fresh request')
})

test('unmount cancels a request and suppresses its callback and retry', async () => {
  let requests = 0, callbacks = 0
  const probe = createVoiceBackendProbe({
    retryMs: 2,
    fetchImpl: async (_url, options) => {
      requests++
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    },
    onError: () => { callbacks++ },
    onBackends: () => { callbacks++ },
  })
  const request = probe.refresh()
  probe.dispose()
  await request
  await delay(10)
  assert.equal(requests, 1)
  assert.equal(callbacks, 0)
})
