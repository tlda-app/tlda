export type PerfFrameRole = 'deck-preview' | 'writing-view' | 'runtime-probe' | 'other-frame'

let nextFrame = 0

/** ID only: never name a browsing-context navigation target. No source identity. */
export function tagPerfFrame(frame: Pick<HTMLIFrameElement, 'id'>, role: PerfFrameRole) {
  frame.id = `tlda-perf-frame-${role}-${++nextFrame}`
}

export function htmlPerfFrameRole(url: string, base: string): PerfFrameRole {
  try {
    const params = new URL(url, base).searchParams
    if (params.get('_tldaDeck') !== '1') return 'other-frame'
    return params.get('_tldaWriting') === '1' ? 'writing-view' : 'deck-preview'
  } catch {
    return 'other-frame'
  }
}

/** Classify the browser's recorded culprit, even after its frame was removed. */
export function longTaskFrameRole(entry: { name: string; attribution?: unknown }): PerfFrameRole | 'unknown' {
  if (entry.name !== 'same-origin-descendant' || !Array.isArray(entry.attribution) || entry.attribution.length !== 1) return 'unknown'
  const attribution = entry.attribution[0]
  if (!attribution || attribution.containerType !== 'iframe' || typeof attribution.containerId !== 'string') return 'unknown'
  const match = /^tlda-perf-frame-(deck-preview|writing-view|runtime-probe|other-frame)-[1-9]\d*$/.exec(attribution.containerId)
  return match ? match[1] as PerfFrameRole : 'unknown'
}
