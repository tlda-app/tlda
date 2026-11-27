/**
 * **A tab learns its project's current name.**
 *
 * The record the server returns for a former name (after S2's 308) carries
 * the current name; `?project=` moves to it, and an open tab named in a
 * `project-renamed` event moves too. Other tabs, and other query
 * parameters, are left alone.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { currentProjectName, urlWithRenamedProject } from '../src/projectRename'

const answering = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch

test('a former name resolves to the name its record carries', async () => {
  assert.equal(await currentProjectName('deck-a', '', answering(200, { name: 'deck-b' })), 'deck-b')
  assert.equal(await currentProjectName('deck-b', '', answering(200, { name: 'deck-b' })), 'deck-b')
  assert.equal(await currentProjectName('never', '', answering(404, { error: 'Not found' })), 'never', 'an unknown name stays as it is, and its 404 is the page\'s')
  assert.equal(await currentProjectName('deck-a', '', (async () => { throw new Error('offline') }) as typeof fetch), 'deck-a')
})

test('the request asks for the name it was given, encoded', async () => {
  let asked = ''
  await currentProjectName('deck a', 'https://example.test', (async (url: string) => { asked = url; return new Response('{}') }) as unknown as typeof fetch)
  assert.equal(asked, 'https://example.test/api/projects/deck%20a')
})

test('only a URL naming the renamed project moves, keeping the rest', () => {
  assert.equal(urlWithRenamedProject('https://example.test/?project=deck-a&page=3#s2', 'deck-a', 'deck-b'), 'https://example.test/?project=deck-b&page=3#s2')
  assert.equal(urlWithRenamedProject('https://example.test/?project=other', 'deck-a', 'deck-b'), null)
  assert.equal(urlWithRenamedProject('https://example.test/docs/deck-a/app/x.html', 'deck-a', 'deck-b'), null, 'a path route is the server\'s redirect, not this')
})
