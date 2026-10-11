/**
 * The body of an AV sticky: its ink, replayed in a read-only player, and the
 * transport under it. Separate from the shape util so this file exports only a
 * component.
 */

import { useMemo } from 'react'
import { HTMLContainer, Tldraw, stopEventPropagation, type TLAnyShapeUtilConstructor } from 'tldraw'
import { LICENSE_KEY } from '../activeConfig'
import { useDocViewPlayback } from '../recording/useDocViewPlayback'
import { documentShapeUtils } from '../recording/docViewPlayback'
import { formatTimecode } from '../recording/timeControls'
import { STICKY_TRANSPORT_H } from '../sticky/stickyGeometry'
import type { AvStickyShape } from './AvStickyShape'
import './AvStickyShape.css'

/**
 * The document's utils with culling off.
 *
 * The player sits inside a shape, so the rectangle it measures for its viewport
 * is the on-screen one, scaled by the document's zoom, while it draws at its
 * own scale. Away from zoom 1 the two disagree and tldraw would cull ink near
 * the edges as off-screen. A sticky's whole content is meant to be visible, so
 * nothing in its player is culled.
 */
function uncullable(utils: TLAnyShapeUtilConstructor[]): TLAnyShapeUtilConstructor[] {
  return utils.map(Util => {
    const Base = Util as unknown as new (...args: never[]) => { canCull(shape: unknown): boolean }
    return class extends Base {
      override canCull() { return false }
    } as unknown as TLAnyShapeUtilConstructor
  })
}

const PLAYER_COMPONENTS = { Background: null, Grid: null }

export function AvStickyBody({ shape }: { shape: AvStickyShape }) {
  const { w, h, doc, recordingId, originX, originY } = shape.props
  const inkH = Math.max(0, h - STICKY_TRANSPORT_H)
  // The recording's own coordinates are the page the ink was written on, so
  // the player looks at the region the sticky was cut from, wherever it is now.
  const camera = useMemo(() => ({ x: -originX, y: -originY, z: 1 }), [originX, originY])
  const playback = useDocViewPlayback(doc, recordingId ? `draft:${recordingId}` : undefined, {
    camera,
    restAtEnd: true,
  })
  const shapeUtils = useMemo(() => {
    const utils = documentShapeUtils()
    return utils ? uncullable(utils) : null
  }, [])
  const { store, meta, currentMs, duration, playing, play, pause, scrub, attachAudio, audioSrc, hasAudio, noteAudioMissing } = playback

  return (
    <HTMLContainer className="tlda-av-sticky" style={{ width: w, height: h }}>
      <div className="tlda-av-sticky-ink" style={{ height: inkH }}>
        {store && shapeUtils ? (
          <Tldraw
            store={store}
            shapeUtils={shapeUtils}
            licenseKey={LICENSE_KEY}
            hideUi
            components={PLAYER_COMPONENTS}
            onMount={playback.onEditorMount}
          />
        ) : (
          <span className="tlda-av-sticky-status">{meta ? 'loading…' : 'loading recording…'}</span>
        )}
      </div>
      <div
        className="tlda-av-sticky-transport"
        style={{ height: STICKY_TRANSPORT_H }}
        onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation}
        onDoubleClick={stopEventPropagation}
      >
        <button
          type="button"
          onClick={() => (playing ? pause() : play())}
          disabled={duration <= 0}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? '❙❙' : '▶'}
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(1, duration)}
          value={Math.min(currentMs, duration)}
          onChange={event => scrub(Number(event.target.value))}
          aria-label="Playhead"
        />
        <span className="tlda-av-sticky-time">
          {formatTimecode(currentMs)} / {formatTimecode(duration)}{hasAudio ? '' : ' · no audio'}
        </span>
        {audioSrc && <audio ref={attachAudio} src={audioSrc} preload="metadata" onError={noteAudioMissing} />}
      </div>
    </HTMLContainer>
  )
}
