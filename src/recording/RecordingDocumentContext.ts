import { createContext } from 'react'

/** Stored recording identity, scoped to this player rather than the current book. */
export const RecordingDocumentContext = createContext<string | null>(null)
