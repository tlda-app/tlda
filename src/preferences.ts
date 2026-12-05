/**
 * User preferences — configurable defaults for things that have no other UI.
 *
 * NOT for settings that already have direct-manipulation controls
 * (zone width slider, warm mode button, layout toggles, etc.)
 *
 * Backed by server-side fleet_prefs table (per fleet user ID).
 * Local cache makes getPref() synchronous; loadPrefs() populates it async.
 */

import type { CurveHandles } from './curveEditor.ts'
import { DEFAULT_CURVE } from './curveEditor.ts'
import { DEFAULT_READABILITY_PROFILES, migrateReadabilityProfiles, type ReadabilityProfiles } from './readabilityDefaults.ts'
import { fleetDurable, fleetEphemeral } from './fleet/fleet-data.mjs'
import type { FleetNudgeGridGuide } from './shapes/fleet-nudge-grid'

export const DEFAULT_RADIO_SUBTITLE_DWELL_SEC = 15
export const MIN_RADIO_SUBTITLE_DWELL_SEC = 3
export const MAX_RADIO_SUBTITLE_DWELL_SEC = 120

export function normalizeRadioSubtitleDwellSec(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_RADIO_SUBTITLE_DWELL_SEC
  return Math.min(MAX_RADIO_SUBTITLE_DWELL_SEC, Math.max(MIN_RADIO_SUBTITLE_DWELL_SEC, parsed))
}

const DEFAULTS = {
  'voice-note-color': 'yellow' as string,
  'response-curve': DEFAULT_CURVE as CurveHandles,
  'known-devices': {} as Record<string, { lastSeen: string }>,
  'device-names': {} as Record<string, string>,
  // Where you were reading in each document, as a distance in page units from
  // the document's top edge. Per person, because a reading position is one
  // reader's place and not a property of the document. Here rather than in its
  // own table because opening a document must not wait on a round trip: prefs
  // are already in memory by then, and a camera that arrives and then corrects
  // itself is two jumps. See src/readingPosition.ts.
  'reading-positions': {} as Record<string, number>,
  'deck-display-depths': {} as Record<string, import('./deck-display-depth').DeckDepthChoice>,
  // Quarto/Reveal speaker notes (`::: {.notes}` -> `<aside class="notes">`).
  // Pure boolean toggle controlled from the deck toolbar (`chat#10410013`, `chat#10410015`).
  'deck-speaker-notes': false as boolean,
  // What steps a step cue for this viewer, one choice per format. Slides step
  // on a click; a chapter's own sequence script steps on hover. Each rendered
  // page gets its format's value as data-cue-trigger on <html>
  // (src/iframeCueTrigger.ts).
  'cue-trigger-slides': 'click' as 'click' | 'hover',
  'cue-trigger-chapters': 'hover' as 'click' | 'hover',
  // Default OFF (Skip, 2026-06-21): voice is opt-in, so a fresh/anonymous client
  // (incl. automated/Playwright tabs) never opens the paid Deepgram path on
  // defaults — that default was the source of the Deepgram cost. The user selects
  // a backend in Preferences; until then voice is silent. There is NO fallback:
  // a selected backend that's unreachable goes quiet, it never switches.
  'voice-backend': '' as string,
  'voice-toggle-key': 'ShiftRight' as string,
  'voice-hud-meter': 'background' as string,
  'voice-submit-words': 'send, send it, sent' as string,
  'source-editor-voice-target': false as boolean,
  'voice-pcm-backlog-mb': 64 as number,
  // Holding the pen still for a second opens a circle of tools (eraser,
  // highlighter, Browse, pen). Default on; off removes the circle entirely.
  'pen-tool-wheel': true as boolean,
  // Radio subtitle popup cards: opt-in by default (Skip, 2026-11-25).
  'radio-subtitles-enabled': false as boolean,
  'radio-subtitle-dwell-sec': DEFAULT_RADIO_SUBTITLE_DWELL_SEC as number,
  // Browser/OS web notifications: opt-in by default (Skip, 2026-11-25).
  'web-notifications-enabled': false as boolean,
  // Voice→Deepgram conservation feel (sent to the bridge on connect). Idle cutoff
  // = ms of no speech before the upstream session is torn down (stays warm across
  // a thinking pause, closes an abandoned one). Pre-roll = ms of audio buffered
  // while paused so resume never clips the first words. Resume RMS = energy a
  // frame must exceed to count as speech (vs a silent-but-live mic) and reconnect.
  'voice-idle-cutoff-ms': 30000 as number,
  'voice-preroll-ms': 300 as number,
  'voice-resume-rms': 250 as number,
  // Deepgram recognition window (applied via the bridge's voiceParams hook).
  // endpointing = ms of silence before Deepgram finalizes an utterance;
  // utterance_end_ms = ms before it emits UtteranceEnd. Raise both if Deepgram
  // keeps cutting off the tail of a sentence.
  'voice-endpointing': 300 as number,
  'voice-utterance-end-ms': 1000 as number,
  // Enter waits for the dictated tail to finalize before it sends, so the message
  // carries Deepgram's revision rather than the provisional interim that was on
  // screen. These two bound that wait; neither is a pacing knob.
  // carry-backstop = the bridge's own forward-release of a carried epoch.
  // finalize-wait = how long Enter holds before sending what he has anyway. It sits
  // above the bridge's backstop on purpose, so the bridge releases first and this is
  // a last resort. Enter ALWAYS sends when it elapses — it never swallows a send.
  'voice-carry-backstop-ms': 800 as number,
  'voice-finalize-wait-ms': 1500 as number,
  'readability-profiles': DEFAULT_READABILITY_PROFILES as ReadabilityProfiles,
  'fleet-agents-view': { sort: 'active', asc: false } as import('./shapes/fleet-agent-panel-order').AgentPanelView,
  // Default Agents panel scope when inside a project: filter to the current
  // project by default so collaborators see who is working with them here;
  // power users can switch to 'all' for the whole fleet.
  'fleet-agents-default-scope': 'project' as 'project' | 'all',
  // The Agents panel filter a person set or cleared themselves. Null until they
  // do; from then on it seeds the panel on every mount, so a cleared filter
  // stays cleared across reloads and document switches (Skip, 2026-11-30: "I
  // have hit clear filter like a million times").
  'fleet-agents-filter': null as import('./shapes/agent-panel-filter').AgentPanelFilter | null,
  // Default Traffic mode when opening or seeding a new chat panel.
  // 'dm' shows DM messages + tools/terminal prose without cross-agent chatter.
  'fleet-chat-default-mode': 'dm' as 'dm-chat' | 'dm-quiet' | 'dm' | 'agent',
  'fleet-maximized-size': null as { w: number; h: number } | null,
  // The snap lines a layout made permanent, per project + person + device. Here
  // rather than in the room because a layout is one person's on one device, and
  // here rather than recomputed because a layout is placed once and does not
  // reflow — the lines have to describe the box it actually made. Written by
  // createFleetLayout, read by the panel nudge. See shapes/fleet-permanent-guide-store.ts.
  'layout-permanent-guides': {} as Record<string, FleetNudgeGridGuide[]>,
  // Per-tool fold heights for monitoring/tool-call content (lines). 0 = never fold.
  // Communication (messages, images) is never folded and has no pref here.
  'fold-bash-lines': 10 as number,
  'fold-write-lines': 10 as number,
  'fold-md-lines': 0 as number,
  'fold-diff-lines': 0 as number,
  // Agents' thinking rows, folded like everything else that folds (Skip,
  // chat#11044877: "just add a fold limit for it like everything else").
  'fold-reasoning-lines': 3 as number,
  // The thread card's range view, in messages. Skip: "it can't be five
  // messages, it's gotta be like three, two", and on the unit: "not the message
  // scale, like, the thing scale" -- a row, whether it's a message or an
  // activity entry. Not lines: the card shows a range, and a line count would
  // cut a message in half to hit it.
  'thread-front-messages': 3 as number,
  'thread-tail-messages': 2 as number,
  'semantic-operation-page-size': 40 as number,
  // Document panel hover trigger width. This is the same value the old ToC
  // bottom thumb adjusted. Skip, 2026-08-18: "make th eTOC hover region as wide
  // as possile" / "shit as visible as possible" — so the default is the widest
  // the zone goes, which is the panel itself (ZONE_WIDTH_MAX in TocTab.tsx).
  // This is THE default: getPref falls back to it, so a constant raised in
  // TocTab alone would never have reached anyone.
  // Must agree with ZONE_WIDTH_DEFAULT in panels/TocTab.tsx, which carries the
  // decision and both of Skip's rulings on it. This is the value a reader
  // actually gets, since getPref never reports a pref unset.
  'toc-hover-zone-width': 50 as number,
  // The labelled TOC controls remain the discoverable default. Compact mode
  // keeps the same controls and actions, but presents their glyphs in one row.
  'toc-controls-compact': false as boolean,
  // Open the document panel from the explicit ToC button by default. Desktop
  // readers who prefer the former always-present hover strip can opt back into
  // it; phone, touch, and slides surfaces remain button-driven regardless.
  'toc-button-mode': true as boolean,
  // Provenance/cascade surfacing mode. off = no surfacing (also hides the ribbon
  // hover tooltip). hover = ephemeral tooltip; panel = docked side panel; inline =
  // click-to-pin card. Default off for a quieter reading surface (Skip, 2026-11-25).
  'provenance-display-mode': 'off' as string,
  // Todd's optional automatic turn-end introspection poke. Read live over
  // /api/fleet/prefs. Default off: the routine automatic watchdog is task-kick
  // for genuinely idle active tasks; this poke is available manually unless
  // explicitly enabled here.
  'todd-self-check-auto-enabled': false as boolean,
  'todd-self-check-countdown-sec': 30 as number,
  'bot-self-check-enabled': {} as Record<string, boolean>,
  'bot-self-check-countdown-sec': {} as Record<string, number>,
  // Source editor writes are checkpoints, not a stream — see AGENTS.md
  // "Project as world". A write commits when you click out or leave insert
  // mode; this is the third boundary, for when you stop without doing either.
  // Seconds of no typing before the editor commits on its own.
  'source-write-idle-sec': 4 as number,
  // Whether the source editor and the rendered document follow each other.
  // follow = each follows the other's scrolling (never while you type, never
  // on a rebuild); off = nothing moves on its own, and the editor names where
  // the document is when the two drift apart, with a click to rejoin.
  // Off by default: Skip, chat#10448947, "off is just elastic". A stored
  // 'elastic' from before is read as off (loadPrefs).
  'source-editor-motion': 'off' as 'follow' | 'off',
  // What sends the editor's text to the app for a build: a typing pause (and
  // leaving the editor), leaving the editor only, or Cmd-S / the status click.
  'source-save-trigger': 'pause' as 'pause' | 'leave' | 'manual',
  // Where Cmd-click on a rendered passage opens its source. Default 'browser'
  // opens (or places) the in-browser source editor so collaborators don't need
  // local texsync; Cmd-Shift-click always picks the other one.
  'source-click-target': 'browser' as 'browser-visible' | 'browser' | 'local',
  // Preferences panel disclosure state. Kept server-backed so touch-only
  // devices don't need localStorage access to recover usable panel space.
  'prefs-open-sections': ['appearance'] as string[],
}

export type PrefKey = keyof typeof DEFAULTS

export const VOICE_BACKEND_DEVICE_STORAGE_KEY = 'tlda:device-pref:voice-backend'

function hasLocalVoiceBackendStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined'
      && typeof localStorage?.getItem === 'function'
      && typeof localStorage?.setItem === 'function'
  } catch {
    // Accessing localStorage can throw in restricted browser contexts.
    return false
  }
}

function readLocalVoiceBackend(): string | null {
  if (!hasLocalVoiceBackendStorage()) return null
  try {
    return localStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY)
  } catch {
    // Storage reads can fail in restricted browser contexts; treat as unset.
    return null
  }
}

function writeLocalVoiceBackend(value: string): void {
  if (!hasLocalVoiceBackendStorage()) return
  try {
    localStorage.setItem(VOICE_BACKEND_DEVICE_STORAGE_KEY, value)
  } catch {
    // Storage writes can fail under quota or private-mode restrictions; _cache keeps the session value.
  }
}

const _cache: Partial<typeof DEFAULTS> = {}
const _listeners = new Set<() => void>()
let _userId: string | null = null
let _loadError: string | null = null

let _loadedResolve: (() => void) | null = null
const _loaded = new Promise<void>(r => { _loadedResolve = r })

/** Resolves after the first loadPrefs() completes (or fails). Callers that
 * read prefs at startup should await this to avoid racing against the
 * async fetch — otherwise getPref() returns DEFAULTS even when the user
 * has a saved value. */
export function whenPrefsLoaded(): Promise<void> { return _loaded }

export function parseCsvPref(value: unknown): string[] {
  return String(value || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
}

function _notify() { _listeners.forEach(cb => cb()) }

export function subscribePref(cb: () => void): () => void {
  _listeners.add(cb)
  return () => _listeners.delete(cb)
}

export function getPrefsLoadError(): string | null { return _loadError }

export function getPref<K extends PrefKey>(key: K): (typeof DEFAULTS)[K] {
  if (key === 'voice-backend') {
    if (hasLocalVoiceBackendStorage()) {
      const localVal = readLocalVoiceBackend()
      return (localVal !== null ? localVal : DEFAULTS['voice-backend']) as (typeof DEFAULTS)[K]
    }
    return ('voice-backend' in _cache ? _cache['voice-backend'] : DEFAULTS['voice-backend']) as (typeof DEFAULTS)[K]
  }
  return (key in _cache ? _cache[key] : DEFAULTS[key]) as (typeof DEFAULTS)[K]
}

export function setPref<K extends PrefKey>(key: K, value: (typeof DEFAULTS)[K]) {
  if (key === 'voice-backend') {
    const strVal = String(value ?? '')
    _cache['voice-backend'] = strVal
    writeLocalVoiceBackend(strVal)
    _notify()
    return
  }
  _cache[key] = value
  _notify()
  if (_userId) {
    fleetDurable('prefs-set', { user: _userId, key, value })
      .catch((e: Error) => console.warn('[prefs] save failed:', e.message))
  }
}

export function getAllPrefs(): typeof DEFAULTS {
  return { ...DEFAULTS, ..._cache, 'voice-backend': getPref('voice-backend') }
}

/** Fetch all prefs for a user and populate the local cache. Call after login. */
export async function loadPrefs(userId: string): Promise<void> {
  _userId = userId
  let loaded = false
  try {
    const data = await fleetEphemeral('prefs-get-all', { user: userId })
    const readability = migrateReadabilityProfiles(data?.['readability-profiles'])
    const { 'voice-backend': serverVoiceBackend, ...restData } = data || {}
    const localVoiceBackend = readLocalVoiceBackend()
    let resolvedVoiceBackend = DEFAULTS['voice-backend']
    if (localVoiceBackend !== null) {
      resolvedVoiceBackend = localVoiceBackend
    } else if (typeof serverVoiceBackend === 'string' && serverVoiceBackend.length > 0) {
      resolvedVoiceBackend = serverVoiceBackend
      writeLocalVoiceBackend(serverVoiceBackend)
    }
    // Elastic and Off were folded into one Off (chat#10448947); a stored
    // 'elastic' is rewritten once so it reads as the choice it now is.
    const motionMigrated = restData['source-editor-motion'] === 'elastic'
    if (motionMigrated) restData['source-editor-motion'] = 'off'
    Object.assign(_cache, {
      ...restData,
      'readability-profiles': readability.profiles,
      'voice-backend': resolvedVoiceBackend,
    })
    if (motionMigrated) {
      fleetDurable('prefs-set', { user: userId, key: 'source-editor-motion', value: 'off' })
        .catch((e: Error) => console.warn('[prefs] motion migration save failed:', e.message))
    }
    if (readability.migrated) {
      fleetDurable('prefs-set', { user: userId, key: 'readability-profiles', value: readability.profiles })
        .catch((e: Error) => console.warn('[prefs] readability migration save failed:', e.message))
    }
    _loadError = null
    _notify()
    loaded = true
  } catch (e) {
    _loadError = e instanceof Error ? e.message : String(e)
    _notify()
    console.warn('[prefs] load failed; using defaults until preferences reconnect:', e)
  }
  finally {
    if ((loaded || _loadError) && _loadedResolve) { _loadedResolve(); _loadedResolve = null }
  }
}

export { DEFAULTS }
