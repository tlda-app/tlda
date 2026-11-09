import { createContext } from 'react'

export const ClassroomNavigation = createContext<{
  anchor?: string
  // A deck has the size its publication declares; the frame does not follow
  // the height the deck reports, which only shrinks as the deck scales to fit.
  fixedSize?: { w: number; h: number }
  open: (source: string, path: string, anchor: string | null, title: string | null) => void
} | null>(null)
