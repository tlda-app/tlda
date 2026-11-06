import { createContext, type ReactNode } from 'react'
import type { PageTextData } from './TextSelectionLayer'
import type { ProofPair } from './svgDocumentLoader'
import type { SlideInfo } from './loaders/types'
import type { DeckLayout } from './loaders/deckLayout'
import type { BuildError, BuildWarning } from './useYjsSync'
import type { PreviewUrl } from './hooks/docVersionReload'

/** Stable project info — set once per project load, never changes during session. */
export interface ProjectContextValue {
  projectName: string
  title?: string
  format?: 'svg' | 'png' | 'html' | 'slides' | 'markdown' | 'qmd' | 'pdf'
  pages: Array<{
    bounds: { x: number; y: number; width: number; height: number }
    width: number
    height: number
    textData?: PageTextData | null
    shapeId?: string
    /** This reader's already-loaded current page URL; never synchronized. */
    src?: string
    file?: string
    source?: { file?: string }
    tldrawPageId?: string
    title?: string
    presentationLocation?: string
    variant?: 'chapter' | 'slides' | 'solutions'
  }>
  slideInfo?: SlideInfo[]
  deckLayout?: DeckLayout
  /** Original 1-based project page when an app route scopes the panel locally. */
  projectPageNumber?: number
  targets?: Array<{ name: string; title: string; pages: number }>
}

/** Volatile panel state — toggles, loading flags, history slider, etc. */
export interface PanelContextValue {
  previewUpdatesPaused?: boolean
  pendingPreviewVersion?: string | null
  onTogglePreviewUpdates?: () => void
  heldPreviewUrls?: ReadonlyMap<string, string> | null
  previewUrls?: ReadonlyMap<string, PreviewUrl>
  previewResuming?: boolean
  proofPairs?: ProofPair[]
  proofMode?: boolean
  onToggleProof?: () => void
  proofLoading?: boolean
  role?: 'presenter' | 'viewer'
  onToggleRole?: () => void
  panelsLocal?: boolean
  onTogglePanelsLocal?: () => void
  buildErrors?: BuildError[]
  buildWarnings?: BuildWarning[]
  // Spatial timeline overlay
  timelineActive?: boolean
  onToggleTimeline?: () => void
  // Currently displayed shadow version (null = showing the current project).
  // Used to stamp outgoing chats with the project version the user is viewing.
  shadowActiveVersion?: { hash: string; timestamp: number } | null
  wholeDocumentDiffVisible?: boolean
  wholeDocumentDiffLoading?: boolean
  wholeDocumentDiffError?: string | null
  onToggleWholeDocumentDiff?: () => void
  bridgeVisible?: boolean
  bridgeLoading?: boolean
  bridgeError?: string | null
  bridgeBuildCount?: number
  onToggleEditBridge?: () => void
  onHandOffCleanup?: () => void
  bridgeFromHash?: string | null
  bridgeToHash?: string | null
  bridgeUpperPinned?: boolean
  onPinBridgeUpper?: () => void
}

export const ProjectContext = createContext<ProjectContextValue | null>(null)
export const PanelContext = createContext<PanelContextValue | null>(null)

/** Bottom-left panels + agent pill — rendered inside InFrontOfTheCanvas for TLDraw event handling */
export const BottomPanelsContext = createContext<ReactNode>(null)
export const AgentPillContext = createContext<ReactNode>(null)
