import { FleetStore } from './fleet-store.mjs'

const store = new FleetStore(process.env.TLDA_FLEET_DB, { readonly: true, taskDoc: false })
const METHODS = new Set([
  'agentIdsWithModels',
  'distinctAgentModels',
  'getAgentsByIds',
  'getChatContext',
  'getFleetEventsPage',
  'getSearchStats',
  'resolveAgentQuery',
  'resolveAgentSelector',
  'resolveAgentSpans',
  'searchAll',
  'searchDocHistory',
])

process.on('message', async message => {
  const { id, method, args = [] } = message || {}
  if (message?.kind === 'close') {
    try {
      store.close()
      process.send?.({ kind: 'result', id, result: null })
    } catch (error) {
      process.send?.({ kind: 'result', id, error: { message: error?.message || String(error), stack: error?.stack || null } })
    }
    return
  }
  try {
    if (!METHODS.has(method)) throw new Error(`Fleet search process has no method '${method}'`)
    // Test seam: hold the child inside a synchronous call, as a slow query
    // does, for the methods named (searchAll unless told otherwise).
    const blockMethods = String(process.env.TLDA_SEARCH_TEST_BLOCK_METHODS || 'searchAll').split(',')
    if (blockMethods.includes(method) && Number(process.env.TLDA_SEARCH_TEST_BLOCK_MS || 0) > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.TLDA_SEARCH_TEST_BLOCK_MS))
    }
    store._activeSearchContext = args.find(arg => arg?._requestContext)?._requestContext || null
    const result = await store[method](...args)
    store._activeSearchContext = null
    const meta = result?.autoWindowSince ? { autoWindowSince: result.autoWindowSince } : undefined
    process.send?.({ kind: 'result', id, result, ...(meta ? { meta } : {}) })
  } catch (error) {
    store._activeSearchContext = null
    process.send?.({ kind: 'result', id, error: { message: error?.message || String(error), stack: error?.stack || null } })
  }
})

process.on('disconnect', () => {
  store.close()
  process.exit(0)
})

process.send?.({ kind: 'ready' })
