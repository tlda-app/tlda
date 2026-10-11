import assert from 'node:assert/strict'
import test from 'node:test'

import { syncSchema } from '../server/lib/sync-rooms.mjs'
import {
  STICKY_EMPTY_INK_H,
  STICKY_MIN_W,
  STICKY_PADDING,
  STICKY_TRANSPORT_H,
  stickyFrame,
  unionBox,
} from '../src/sticky/stickyGeometry.ts'

function stickyRecord(props: Record<string, unknown>) {
  return {
    id: 'shape:sticky-test',
    typeName: 'shape',
    type: 'av-sticky',
    x: 10,
    y: 20,
    rotation: 0,
    isLocked: false,
    opacity: 1,
    parentId: 'page:page',
    index: 'a1',
    meta: {},
    props,
  }
}

// The record `StickyLayer` creates on wrap. A prop the server does not know is
// a TLSyncError that drops the room for everyone in it.
test('the sync server accepts the sticky a wrap creates', () => {
  assert.doesNotThrow(() => syncSchema.types.shape.validate(stickyRecord({
    w: 180, h: 112, doc: 'project', recordingId: 'rec-abc', originX: 10, originY: 20,
  })))
})

test('the sync server refuses a sticky without its recording', () => {
  assert.throws(() => syncSchema.types.shape.validate(stickyRecord({
    w: 180, h: 112, doc: 'project', originX: 10, originY: 20,
  })))
})

// The copies of the solution and the answer a marking sticky is opened with.
test('the sync server accepts a copied callout', () => {
  assert.doesNotThrow(() => syncSchema.types.shape.validate({
    ...stickyRecord({}),
    type: 'html-snapshot',
    props: { w: 400, h: 300, cssW: 800, cssH: 600, html: '<!doctype html><p>copy</p>', label: 'Solution exr-1' },
  }))
})

test('the sync server refuses a copied callout without its document', () => {
  assert.throws(() => syncSchema.types.shape.validate({
    ...stickyRecord({}),
    type: 'html-snapshot',
    props: { w: 400, h: 300, cssW: 800, cssH: 600, label: 'Solution exr-1' },
  }))
})

test('ink bounds grow to include every stroke, erased ones included', () => {
  let written = unionBox(null, { x: 0, y: 0, w: 10, h: 10 })
  written = unionBox(written, { x: 50, y: -5, w: 10, h: 10 })
  assert.deepEqual(written, { x: 0, y: -5, w: 60, h: 15 })
})

test('a sticky is placed over the ink it was cut from, with room for its transport', () => {
  const frame = stickyFrame({ x: 100, y: 200, w: 300, h: 40 }, { x: 0, y: 0, w: 1000, h: 800 })
  assert.deepEqual(frame, {
    x: 100 - STICKY_PADDING,
    y: 200 - STICKY_PADDING,
    w: 300 + 2 * STICKY_PADDING,
    h: 40 + 2 * STICKY_PADDING + STICKY_TRANSPORT_H,
  })
})

test('a tick mark still gets a transport wide enough to use', () => {
  const frame = stickyFrame({ x: 100, y: 200, w: 4, h: 4 }, { x: 0, y: 0, w: 1000, h: 800 })
  assert.equal(frame.w, STICKY_MIN_W)
  assert.equal(frame.x, 100 - STICKY_PADDING)
})

test('a voice-only sticky lands in the middle of what the writer was looking at', () => {
  const frame = stickyFrame(null, { x: 1000, y: 2000, w: 800, h: 600 })
  assert.equal(frame.w, STICKY_MIN_W)
  assert.equal(frame.h, STICKY_EMPTY_INK_H + STICKY_TRANSPORT_H)
  assert.equal(frame.x + frame.w / 2, 1400)
  assert.equal(frame.y + frame.h / 2, 2300)
})
