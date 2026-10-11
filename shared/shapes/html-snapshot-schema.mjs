/**
 * html-snapshot-schema.mjs — the prop validators for the `html-snapshot`
 * custom shape, imported by BOTH the client shape util
 * (src/shapes/HtmlSnapshotShape.tsx) and the server sync schema
 * (server/lib/sync-rooms.mjs), so the two cannot drift.
 *
 * A snapshot is a piece of a rendered document copied out whole: its markup
 * with every stylesheet and image it uses carried inside (`html`, a complete
 * document for an iframe's srcdoc). It depends on nothing it was copied from,
 * so it renders the same for a reader who could never open the original.
 *
 * `cssW`/`cssH` are the size it was laid out at, in its own CSS pixels; `w`/`h`
 * are its size on the page. The body is drawn at its own size and scaled.
 */

import { T } from '@tldraw/validate'

export const htmlSnapshotProps = {
  w: T.number,
  h: T.number,
  cssW: T.number,
  cssH: T.number,
  html: T.string,
  /** What it is a copy of, for a person reading the canvas: "Solution", a name. */
  label: T.string,
}
