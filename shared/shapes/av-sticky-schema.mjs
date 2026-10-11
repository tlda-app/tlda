/**
 * av-sticky-schema.mjs — the prop validators for the `av-sticky` custom shape,
 * imported by BOTH the client shape util (src/shapes/AvStickyShape.tsx) and the
 * server sync schema (server/lib/sync-rooms.mjs), so the two cannot drift.
 *
 * A sticky is the wrapped contents of one sticky layer: ink and voice on one
 * clock. It holds no child shapes. Its content is its recording, and what it
 * shows at rest is that recording's final state. See docs/layer-to-frame.md.
 *
 * `originX`/`originY` are the page point of the sticky's top-left corner in the
 * recording's own coordinates — the layer the ink was written on — so the
 * player can show that region wherever the sticky is later moved.
 */

import { T } from '@tldraw/validate'

export const avStickyProps = {
  w: T.number,
  h: T.number,
  /** The project the recording is stored under. */
  doc: T.string,
  recordingId: T.string,
  originX: T.number,
  originY: T.number,
}
