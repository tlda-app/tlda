import { useContext, type ReactNode } from 'react'
import { BottomPanelsContext, AgentPillContext } from './PanelContext'
import { SpatialWorldMap } from './overlays/SpatialWorldMap'
import { RibbonLane } from './shapes/RibbonLane'
import { ProvenancePanel } from './shapes/ProvenancePanel'
import { ProvenanceInline } from './shapes/ProvenanceInline'
import { PhoneOverlay, HighlighterButton, SemanticHighlightPill, VoiceNoteButton, MicToggleButton, VoiceTargetFollower } from './DocumentPanel'
import { RecognizeButton } from './overlays/RecognizeButton'
import { HighlighterSlider } from './shapes/HighlighterSliderShape'
import { ToolNameHud } from './overlays/ToolNameHud'
import { PenToolWheel } from './overlays/PenToolWheel'
import { ChromeConditions } from './chrome/ChromeConditions'
import type { SvgDocument } from './svgDocumentLoader'

export function DocumentCanvasControls({ document, panel, attention, version, fleetGuides }: {
  document: SvgDocument
  panel: ReactNode
  attention?: ReactNode
  version?: ReactNode
  fleetGuides?: ReactNode
}) {
  const panels = useContext(BottomPanelsContext)
  const agentPill = useContext(AgentPillContext)
  // One chrome, every format. Presenting a document is a way of looking at
  // it, not a different application, so it carries the controls the document
  // carries. This used to be a ternary on `isPresentation` that dropped
  // RibbonLane, ProvenancePanel and ProvenanceInline — three of twenty-one —
  // which is what made the presentation surface's controls "not the usual
  // ones."
  //
  // The classroom drops the fleet controls and the version stamp, and adds
  // the recordings entry point. Everything else is the same list.
  return <>
    <SpatialWorldMap projectName={document.name} projectTitle={document.title || document.name} />
    <RibbonLane /><ProvenancePanel /><ProvenanceInline />{panel}<PhoneOverlay />
    <HighlighterButton /><VoiceNoteButton /><MicToggleButton /><VoiceTargetFollower />
    <SemanticHighlightPill />
    {attention}
    <RecognizeButton />
    {panels}{agentPill}<HighlighterSlider /><ToolNameHud /><PenToolWheel />
    {version}
    {fleetGuides}
    <ChromeConditions />
  </>
}
