import { createContext } from 'react'

export const ClassroomNavigation = createContext<{
  anchor?: string
  open: (source: string, path: string, anchor: string | null, title: string | null) => void
} | null>(null)
