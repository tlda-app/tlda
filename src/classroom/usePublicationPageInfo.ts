import { useCallback, useEffect, useState } from 'react'
import { FILES_BASE } from '../pageSource'
import type { PublishedAssignmentPage } from './assignmentMatch'
import { isAbsentPublication } from '../../shared/classroom-publication-page.mjs'

/** Read the existing finished artifact's page-info; do not invent associations. */
export function usePublicationPageInfo(enabled: boolean) {
  const [result, setResult] = useState<{ attempt: number; pages: PublishedAssignmentPage[] | null; error: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void (async () => {
      const response = await fetch(`${FILES_BASE}page-info.json`)
      // Absence resolves to no pages and NO error, because the caller already
      // has the sentence for it. A real failure still throws.
      if (isAbsentPublication(response.status, response.headers.get('content-type'))) {
        if (!cancelled) setResult({ attempt, pages: null, error: '' })
        return
      }
      if (!response.ok) throw new Error(`Published page metadata could not be read (HTTP ${response.status}).`)
      const result = await response.json()
      if (!Array.isArray(result)) throw new Error('Published page metadata is not a page list.')
      if (result.some(page => !page || typeof page.file !== 'string')) throw new Error('Published page metadata contains an entry without a file identity.')
      if (!cancelled) setResult({ attempt, pages: result, error: '' })
    })().catch(failure => { if (!cancelled) setResult({ attempt, pages: null, error: failure instanceof Error ? failure.message : String(failure) }) })
    return () => { cancelled = true }
  }, [enabled, attempt])
  const current = enabled && result?.attempt === attempt ? result : null
  return { pages: current?.pages ?? null, error: current?.error ?? '', loading: enabled && !current, retry }
}
