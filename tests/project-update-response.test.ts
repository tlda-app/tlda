import assert from 'node:assert/strict'
import test from 'node:test'
import { requireProjectUpdate } from '../src/projectUpdateResponse.ts'

// The index's Archive, Restore and star handlers roll back only when this
// throws; a refused update resolves its fetch, so the status must decide.
test('a refused project update throws the server reason; a successful one resolves', async () => {
  await requireProjectUpdate(new Response(JSON.stringify({ ok: true, archived: false }), { status: 200 }))
  await assert.rejects(
    requireProjectUpdate(new Response(JSON.stringify({ error: 'member: this is a completed book item; use Edit to return it to editing' }), { status: 409 })),
    /completed book item; use Edit/,
  )
  await assert.rejects(requireProjectUpdate(new Response('<html>', { status: 404 })), /HTTP 404/)
})
