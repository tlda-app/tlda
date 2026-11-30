import { backfillShadowRepo, indexShadowCommit } from './doc-history-index.mjs'
import { DocHistoryStore, docHistoryDbPath } from './doc-history-store.mjs'
import { FleetStore } from './fleet-store.mjs'

const store = new FleetStore(process.env.TLDA_FLEET_DB, { readonly: true, taskDoc: false })
// The historical document index, in its own file beside fleet.db. This child
// both queries it and feeds it: the server's main thread only queues a
// committed version, and the git reads and paragraph splitting run here.
const docHistory = new DocHistoryStore(docHistoryDbPath(store.dbPath))
const DOC_HISTORY_METHODS = {
  searchDocHistory: (query, options) => docHistory.searchDocHistory(query, options),
  indexDocVersion: ({ project, hash, repoDir }) => indexShadowCommit({ project, repoDir, hash, store: docHistory }),
  backfillDocHistory: ({ project, repoDir }) => backfillShadowRepo({ project, repoDir, store: docHistory, maxVersions: 1 }),
}
const METHODS = new Set([
  'agentIdsByNameFragment',
  'agentIdsWithModels',
  'backfillDocHistory',
  'distinctAgentModels',
  'getAgentsByIds',
  'getChatContext',
  'getFleetEventsPage',
  'getSearchStats',
  'indexDocVersion',
  'queryChatHistory',
  'queryChatHistoryBlocks',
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
      docHistory.close()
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
    // A history page can use several SQL statements. Hold one read snapshot
    // across them while the main store continues accepting writes through WAL.
    const history = method === 'queryChatHistory' || method === 'queryChatHistoryBlocks'
    const result = history
      ? store.db.transaction(() => store[method](...args))()
      : Object.hasOwn(DOC_HISTORY_METHODS, method)
      ? await DOC_HISTORY_METHODS[method](...args)
      : await store[method](...args)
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
  docHistory.close()
  process.exit(0)
})

// The index file this child reads and feeds, so the document search reads the
// same one rather than re-deriving the fleet store's default path.
process.send?.({ kind: 'ready', docHistoryPath: docHistory.dbPath })
