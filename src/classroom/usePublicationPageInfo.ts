import { createContext, useCallback, useEffect, useState } from 'react'
import { FILES_BASE } from '../pageSource'
import type { PublishedAssignmentPage } from './assignmentMatch'
import { isAbsentPublication } from '../../shared/classroom-publication-page.mjs'

type Page = PublishedAssignmentPage & { file: string; title?: string }
export const PublishedBookContext = createContext<ReturnType<typeof usePublicationPageInfo> | null>(null)

export function usePublicationPageInfo(enabled: boolean, source: 'pages' | 'book' = 'pages') {
  const [result, setResult] = useState<{ attempt: number; pages: Page[] | null; error: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void (async () => {
      const path = source === 'book' ? 'static/book/tlda-manifest.json' : 'page-info.json'
      const response = await fetch(`${FILES_BASE}${path}`)
      // Absence resolves to no pages and NO error, because the caller already
      // has the sentence for it. A real failure still throws.
      if (isAbsentPublication(response.status, response.headers.get('content-type'))) {
        if (!cancelled) setResult({ attempt, pages: null, error: '' })
        return
      }
      if (!response.ok) throw new Error(`Published page metadata could not be read (HTTP ${response.status}).`)
      const data = await response.json()
      if (source === 'book' && (data?.version !== 1 || data.kind !== 'tlda')) throw new Error('The posted book manifest has an unsupported format.')
      const result = source === 'book' ? data.pages : data
      if (!Array.isArray(result)) throw new Error('Published page metadata is not a page list.')
      if (result.some(page => !page || typeof page.file !== 'string')) throw new Error('Published page metadata contains an entry without a file identity.')
      const pages = source === 'book' ? result.map((page: Page) => ({ ...page, file: `static/book/${page.file}` })) : result
      if (!cancelled) setResult({ attempt, pages, error: '' })
    })().catch(failure => { if (!cancelled) setResult({ attempt, pages: null, error: failure instanceof Error ? failure.message : String(failure) }) })
    return () => { cancelled = true }
  }, [enabled, attempt, source])
  const current = enabled && result?.attempt === attempt ? result : null
  return { pages: current?.pages ?? null, error: current?.error ?? '', loading: enabled && !current, retry }
}
