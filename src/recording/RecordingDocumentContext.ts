import { createContext } from 'react'
import type { RecordingMeta } from './recorder'

export interface RecordingPageContext {
  doc: string
  privateDraft: boolean
  /** Original loaded takes, before prelude splicing. Nothing is persisted. */
  recordings: { id: string; recording: RecordingMeta }[]
}

/** Stored recording identity, scoped to this player rather than the current book. */
export const RecordingDocumentContext = createContext<RecordingPageContext | null>(null)
