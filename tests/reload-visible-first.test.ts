import assert from 'node:assert/strict'
import test from 'node:test'
import { reloadVisibleFirst } from '../src/reloadVisibleFirst.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}

test('the on-screen frame is requested first, the hidden one only after it has loaded', async () => {
  const order: string[] = []
  const loads = new Map<string, ReturnType<typeof deferred>>()
  const done = reloadVisibleFirst(['deck', 'writing'], {
    onScreen: id => id === 'deck',
    put: id => { order.push(id); const d = deferred(); loads.set(id, d); return id },
    settled: id => loads.get(id)!.promise,
    stillWanted: () => true,
  })
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(order, ['deck'], 'the hidden frame waits')
  loads.get('deck')!.resolve()
  await done
  assert.deepEqual(order, ['deck', 'writing'])
})

test('with nothing on screen every frame is requested at once', async () => {
  const order: string[] = []
  await reloadVisibleFirst(['deck', 'writing'], {
    onScreen: () => false, put: id => { order.push(id); return id }, settled: () => new Promise(() => {}), stillWanted: () => true,
  })
  assert.deepEqual(order, ['deck', 'writing'])
})

test('a reload superseded while it waits leaves the hidden frame to the newer one', async () => {
  const order: string[] = []
  await reloadVisibleFirst(['deck', 'writing'], {
    onScreen: id => id === 'deck', put: id => { order.push(id); return id }, settled: async () => {}, stillWanted: () => false,
  })
  assert.deepEqual(order, ['deck'])
})
