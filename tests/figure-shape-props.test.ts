import assert from 'node:assert/strict'
import test from 'node:test'

import { diffRecord } from '@tldraw/sync-core'

import { figureShapeProps } from '../src/shapes/figureShapeProps'

// svg-figure creation must OMIT absent optionals, never hold them as
// present-undefined. A retire (store.remove) plus recreate of the same
// deterministic figure id squashes to updated[before, after]; the before
// comes from a JSON snapshot (keys absent) while a creation literal like
// `group: fig.group || undefined` holds the key as undefined — and
// diffRecord emits ['put', undefined] for it, which the JSON wire turns
// into ["put",null]. The server stores the literal null and rejects the
// push (INVALID_RECORD, socket 4099). Incident 2026-10-06, Figure 14.1.

const entry = {
  w: 799,
  h: 388.5,
  svgUrl: 'https://example.test/fig-means-center-1.svg',
  offsetY: 244,
  caption: '\nFigure 14.1: body\n',
  index: 0,
}

function collectPuts(diff: unknown, found: unknown[] = []): unknown[] {
  if (Array.isArray(diff)) {
    if (diff[0] === 'put') found.push(diff[1])
    for (const item of diff) collectPuts(item, found)
  } else if (diff && typeof diff === 'object') {
    for (const value of Object.values(diff)) collectPuts(value, found)
  }
  return found
}

test('omits absent optionals instead of holding undefined', () => {
  const props = figureShapeProps('shape:page-0', { ...entry, caption: null, group: null, pane: null })
  for (const key of ['caption', 'group', 'paneId', 'figureIdx']) {
    assert.equal(key in props, false, `${key} must be absent, not undefined`)
  }
  assert.equal(props.w, 799)
  assert.equal(props.parentShapeId, 'shape:page-0')
})

test('carries present values and inline figureIdx', () => {
  const props = figureShapeProps('shape:page-0', {
    ...entry,
    group: 'g1',
    pane: 'pane-a',
    inline: true,
  })
  assert.equal(props.caption, entry.caption)
  assert.equal(props.group, 'g1')
  assert.equal(props.paneId, 'pane-a')
  assert.equal(props.figureIdx, 0)
})

test('omits figureIdx for non-inline figures', () => {
  const props = figureShapeProps('shape:page-0', { ...entry, inline: false })
  assert.equal('figureIdx' in props, false)
})

test('retire+recreate diff carries no put-undefined (real codec)', () => {
  // before: snapshot-loaded record, optional keys absent (JSON shape)
  const before = {
    id: 'shape:fig-shape:page-0-0',
    typeName: 'shape',
    type: 'svg-figure',
    x: 0,
    y: 244,
    props: {
      w: 799,
      h: 388.5,
      svgUrl: entry.svgUrl,
      parentShapeId: 'shape:page-0',
      offsetY: 244,
      caption: entry.caption,
    },
  }
  // after: recreated by the handler from the same report, nudged like a
  // real re-report (so a patch exists and the codec actually runs)
  const after = {
    ...before,
    y: 250,
    props: figureShapeProps('shape:page-0', { ...entry, group: null, pane: null }),
  }
  const diff = diffRecord(before as never, after as never)
  if (diff === null) return // identical: nothing on the wire at all
  const puts = collectPuts(diff)
  for (const value of puts) {
    assert.notEqual(value, undefined, 'diff must never put undefined (wire null)')
  }
  assert.equal(JSON.stringify(diff).includes('null'), false, 'wire patch must contain no null')
})

test('characterizes the poison: present-undefined diffs to wire null', () => {
  // The old creation literal held absent keys as undefined. This pins the
  // codec behavior the fix relies on — if it ever stops emitting
  // put-undefined here, the regression test above loses its teeth.
  const before = { id: 's', typeName: 'shape', props: { w: 1 } }
  const after = { id: 's', typeName: 'shape', props: { w: 1, group: undefined } }
  const diff = diffRecord(before as never, after as never)
  assert.ok(diff, 'expected a diff for the added-undefined key')
  assert.equal(JSON.stringify(diff), '{"props":["patch",{"group":["put",null]}]}')
})
