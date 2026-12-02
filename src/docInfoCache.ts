/**
 * Module-level cache for per-document JSON assets that are stable within a build:
 *   - proof-info.json  (label regions + proof pairs, ~99KB)
 *   - theorem-map.json (theorem label → display text, ~15KB)
 *
 * Multiple shapes on the same canvas would otherwise each issue an independent
 * fetch with ?t=Date.now() (bypassing the browser cache), repeating 99KB × N
 * on every page load. This module serializes them into a single Promise per
 * projectName and returns the same Promise to all callers.
 *
 * Cache is cleared on signal:reload so a LaTeX rebuild picks up new data.
 */

import { onReloadSignal } from './useYjsSync'
import { STORE_HTTP } from './activeConfig'
import { optionalJson } from './optionalJson'
import { crefDisplay } from '../shared/cref-display.mjs'

const _proofInfoCache = new Map<string, Promise<any>>()
const _theoremMapCache = new Map<string, Promise<any>>()
const _crefNamesCache = new Map<string, Promise<Record<string, string>>>()

onReloadSignal(() => {
  _proofInfoCache.clear()
  _theoremMapCache.clear()
  _crefNamesCache.clear()
})

function assetBase(): string {
  return STORE_HTTP + '/'
}

export function fetchProofInfo(projectName: string): Promise<any> {
  if (!_proofInfoCache.has(projectName)) {
    const base = assetBase()
    _proofInfoCache.set(
      projectName,
      fetch(`${base}docs/${projectName}/proof-info.json`)
        .then(optionalJson)
        .catch(() => null)
    )
  }
  return _proofInfoCache.get(projectName)!
}

export function fetchTheoremMap(projectName: string): Promise<any> {
  if (!_theoremMapCache.has(projectName)) {
    const base = assetBase()
    _theoremMapCache.set(
      projectName,
      fetch(`${base}docs/${projectName}/theorem-map.json`)
        .then(optionalJson)
        .catch(() => null)
    )
  }
  return _theoremMapCache.get(projectName)!
}

/**
 * What \Cref prints for each label of one target's current build, from that
 * build's theorem map: the names a paper's Lean citations go by. Empty when
 * the build wrote no map.
 */
export function fetchCrefNames(projectName: string, target: string): Promise<Record<string, string>> {
  const key = `${projectName}\n${target}`
  if (!_crefNamesCache.has(key)) {
    _crefNamesCache.set(
      key,
      fetch(`${assetBase()}docs/${encodeURIComponent(projectName)}/${encodeURIComponent(target)}-theorem-map.json`)
        .then(response => optionalJson<Record<string, { cref?: string; crefName?: string; envName?: string; number?: string }>>(response))
        .then(map => Object.fromEntries(Object.entries(map || {}).flatMap(([label, record]) => {
          const name = crefDisplay({ type: record?.cref, name: record?.crefName, number: record?.number })
            || (record?.envName && record?.number ? `${record.envName} ${record.number}` : null)
          return name ? [[label, name]] : []
        })))
        .catch(() => ({})),
    )
  }
  return _crefNamesCache.get(key)!
}
