import assert from 'node:assert/strict'
import test from 'node:test'

import { documentProjectFilter, documentProjectMatch, documentResultFilter, groupFleetSearchResults, parseSearchQuery, rankSearchResults, resultKindFilter } from '../shared/fleet-search-query.mjs'
import { parseFilter } from '../shared/fleet-labels.mjs'

test('document project prefilters preserve Boolean context and unknown row fields', () => {
  const filter = query => documentProjectFilter(resultKindFilter(documentResultFilter(parseFilter(parseSearchQuery(query, { autoConjoin: true }).filters.filterExpression))))
  const wanted = filter('type:document (project:a | project:b)')
  assert.deepEqual(['a', 'b', 'excluded'].map(name => documentProjectMatch(wanted, name)), [true, true, false])
  const negated = filter('type:document !(project:excluded & type:document)')
  assert.deepEqual(['a', 'b', 'excluded'].map(name => documentProjectMatch(negated, name)), [true, true, false])
  const unknown = filter('type:document !(project:a & since:2026-11-01)')
  assert.equal(documentProjectMatch(unknown, 'a'), null, 'the date can still decide whether a row from a matches')
  assert.equal(documentProjectMatch(unknown, 'b'), true)
  assert.equal(filter('type:document since:2026-11-01'), null)
})

test('multimodal search ranking keeps conversation ahead of low-specificity document and session echoes', () => {
  const rows = [
    {
      source: 'project',
      type: 'document_content',
      id: 'document:old-report',
      score: 24,
      timestamp: '2026-07-28T00:00:00.000Z',
      text: 'Skip search appears in a broad archived report list.',
    },
    {
      source: 'session',
      role: 'user',
      id: 'session-echo',
      timestamp: '2026-07-30T11:00:00.000Z',
      text: 'Skip search appeared in an inbox echo.',
    },
    {
      source: 'fleet',
      type: 'chat',
      id: 'chat-answer',
      timestamp: '2026-07-29T11:00:00.000Z',
      text: 'Skip search ranking needs the direct conversation first.',
    },
  ]

  const ranked = rankSearchResults(rows, 'Skip search')
  assert.equal(ranked[0].id, 'chat-answer')
  assert.equal(ranked[1].id, 'document:old-report')
  assert.equal(ranked[2].id, 'session-echo')

  const groups = groupFleetSearchResults(ranked)
  assert.deepEqual(groups.map(group => group.id), ['conversation', 'documents', 'sessions'])
  assert.deepEqual(groups.map(group => group.results.map(row => row.id)), [
    ['chat-answer'],
    ['document:old-report'],
    ['session-echo'],
  ])
})
