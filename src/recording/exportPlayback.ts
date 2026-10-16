import { createContext } from 'react'
import type { RecordingMeta } from './recorder'

/** Present only in the PDF operation's disconnected, read-only players. */
export const ExportPlayback = createContext<{
  load: (documentKey: string, id: string) => Promise<RecordingMeta>
  fail: (message: string) => void
} | null>(null)
