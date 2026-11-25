import type { FleetChatFilter } from './fleet-layout-seeding'
import { fleetPanelDefaultProps, type FleetPanelType } from './fleet-panel-registry'
import { singleChatViewportPanelSize } from './fleet-layout-sizing'
import type { Axis } from './document-flow-axis'
import type { FleetNudgeGridGuide } from './fleet-nudge-grid'

export type FleetLayoutVariant = 'single-chat' | 'two-chat' | '3-col' | '2x2' | 'big-chat' | 'both-margins' | 'writing'

export function isTwoMarginLayout(variant: unknown): boolean {
  return variant === 'both-margins' || variant === 'writing'
}

/** Width of the two-margin layout's source editor. On a horizontal deck it sits
 *  in the same band as the other columns, so the fit-to-viewport span counts it
 *  (fleet-layout-context.ts); both read this one number. */
export function twoMarginSourceEditorW(columnW: number): number {
  return Math.round(columnW * 1.5)
}

/** Only a newly selected shared plan opts in; retained layouts are not migrated. */
export function isTwoMarginLayoutShape(shape: { meta?: Record<string, unknown> }): boolean {
  return shape.meta?.fleetLayout === 'both-margins'
}

export type FleetLayoutShapePlan = {
  id: string
  type: any
  x: number
  y: number
  isLocked: boolean
  props: Record<string, any>
  meta?: { fleetLayoutOffset: { x: number; y: number }; fleetLayout?: 'both-margins' }
}

export type FleetLayoutPlan = {
  shapes: FleetLayoutShapePlan[]
  dispatchHudReset: boolean
  /**
   * The lines this layout makes permanent. Skip, 2026-08-25: "the layout chooses
   * which lines it makes permanent."
   *
   * They are not every edge the layout placed. A layout names the lines worth
   * keeping and the rest are just where its panels happened to start. The soft
   * snap otherwise builds its whole grid from the OTHER panels on the page, so a
   * layout that places a single panel — `single-chat`, which is what the phone
   * gets — has nothing to snap to at all. These are what it snaps to.
   */
  permanentGuides: FleetNudgeGridGuide[]
}

/** The four edges of a box, each line spanning that box. */
function boxGuides(x: number, y: number, w: number, h: number): FleetNudgeGridGuide[] {
  return [
    { axis: 'x', line: x, spanFrom: y, spanTo: y + h },
    { axis: 'x', line: x + w, spanFrom: y, spanTo: y + h },
    { axis: 'y', line: y, spanFrom: x, spanTo: x + w },
    { axis: 'y', line: y + h, spanFrom: x, spanTo: x + w },
  ]
}

export type FleetLayoutPlanInput = {
  variant: FleetLayoutVariant | string
  myId: string
  myDevice: string
  anchorX: number
  anchorY: number
  docMaxRight: number
  flowAxis: Axis
  dx: number
  dy?: number
  gap: number
  leftW: number
  columnW: number
  innerColumnW: number
  marginGap: number
  totalH: number
  agentsH: number
  searchH: number
  rightChatH: number
  docviewH: number
  viewport: { w: number; h: number }
  makeSlotId: (slot: string) => string
  defaultChatTrafficMode?: 'normal' | 'quiet' | 'chat'
  filters: [
    FleetChatFilter,
    FleetChatFilter,
    FleetChatFilter,
    FleetChatFilter,
  ]
}

function panelShape(
  type: FleetPanelType,
  input: Omit<FleetLayoutShapePlan, 'type' | 'props'> & { props?: Record<string, any> },
  myId: string,
  myDevice: string,
): FleetLayoutShapePlan {
  return {
    ...input,
    type: type as any,
    props: { ...fleetPanelDefaultProps(type), ...(input.props ?? {}), userId: myId, deviceId: myDevice },
  }
}

export function planFleetLayoutShapes(input: FleetLayoutPlanInput): FleetLayoutPlan {
  const plan = planFleetLayoutInOwnerLane(input.variant === 'writing' ? { ...input, variant: 'both-margins' } : input)
  // Retain the document-to-owner translation for HUD margin classification.
  // It belongs to the shapes: reallocating a lane later would depend on which
  // other owners are still present, not where these panels were placed.
  return {
    ...plan,
    shapes: plan.shapes.filter(shape => input.variant !== 'writing' || shape.type === 'fleet-docview' || shape.type === 'fleet-source-editor' || shape.type === 'fleet-deck-library').map(shape => ({
      ...shape,
      meta: {
        fleetLayoutOffset: { x: input.dx, y: input.dy ?? 0 },
        ...(isTwoMarginLayout(input.variant) ? { fleetLayout: 'both-margins' as const } : {}),
      },
    })),
  }
}

function planFleetLayoutInOwnerLane(input: FleetLayoutPlanInput): FleetLayoutPlan {
  const {
    variant,
    myId,
    myDevice,
    anchorX,
    anchorY,
    docMaxRight,
    flowAxis,
    dx,
    gap,
    leftW,
    columnW,
    innerColumnW,
    marginGap,
    totalH,
    agentsH,
    searchH,
    rightChatH,
    docviewH,
    makeSlotId,
    defaultChatTrafficMode = 'normal',
    filters: [filter1, filter2, filter3, filter4],
  } = input

  if (variant === 'single-chat') {
    const size = singleChatViewportPanelSize(input.viewport)
    return {
      shapes: [
        panelShape('fleet-chat', {
          id: makeSlotId('chat-0'),
          x: anchorX,
          y: anchorY,
          isLocked: false,
          props: { w: size.w, h: size.h, filter: filter1, trafficMode: defaultChatTrafficMode },
        }, myId, myDevice),
      ],
      dispatchHudReset: false,
      // The chat's own full-viewport box, kept. This is the layout that has no
      // second panel to align against, and the box is the one position worth
      // getting back to — drag or resize the chat near an edge of it and it goes
      // there, which is how you fullscreen a chat on the phone.
      permanentGuides: boxGuides(anchorX, anchorY, size.w, size.h),
    }
  }

  if (variant === 'two-chat') {
    // Skip: "I just want fucking two chats next to each other. Fucking sized
    // horizontally to, like, 80% screen width or whatever." — "I don't need a
    // fucking inbox. I don't need a fucking agents panel."
    //
    // So: two chats, nothing else. The width they share is set by the sizing
    // rule above, which measures the screen dimension on the pinned axis; here
    // they just split it.
    return {
      shapes: [
        panelShape('fleet-chat', {
          id: makeSlotId('chat-0'),
          x: anchorX, y: anchorY,
          isLocked: false,
          props: { w: columnW, h: totalH, filter: filter1, trafficMode: defaultChatTrafficMode },
        }, myId, myDevice),
        panelShape('fleet-chat', {
          id: makeSlotId('chat-1'),
          x: anchorX + columnW + gap, y: anchorY,
          isLocked: false,
          props: { w: columnW, h: totalH, filter: filter2, trafficMode: defaultChatTrafficMode },
        }, myId, myDevice),
      ],
      dispatchHudReset: false,
      permanentGuides: [],
    }
  }

  const shapes: FleetLayoutShapePlan[] = [
    panelShape('fleet-inbox', {
      id: makeSlotId('inbox'),
      x: anchorX - leftW - gap, y: anchorY,
      isLocked: false,
      props: { w: leftW, h: agentsH + gap + searchH },
    }, myId, myDevice),
    panelShape('fleet-agents', {
      id: makeSlotId('agents'),
      x: anchorX, y: anchorY,
      isLocked: false,
      props: { w: leftW, h: agentsH },
    }, myId, myDevice),
    panelShape('fleet-search', {
      id: makeSlotId('search'),
      x: anchorX, y: anchorY + agentsH + gap,
      isLocked: false,
      props: { w: leftW, h: searchH },
    }, myId, myDevice),
  ]
  if (variant === 'big-chat') {
    // Big-chat layout: half chat over half source editor, in the inner column.
    // Its width is innerColumnW like every other document-adjacent column --
    // see variantContentW, which has to agree with this or the fit-to-viewport
    // scale and the placement disagree.
    const chatWide = innerColumnW
    const wideChatH = Math.round((totalH - gap) / 2)
    const wideEditorH = totalH - gap - wideChatH
    shapes.push(
      panelShape('fleet-chat', {
        id: makeSlotId('chat-0'),
        x: anchorX + leftW + gap, y: anchorY,
        isLocked: false,
        props: { w: chatWide, h: wideChatH, filter: filter1, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-source-editor', {
        id: makeSlotId('source-editor'),
        x: anchorX + leftW + gap, y: anchorY + wideChatH + gap,
        isLocked: false,
        props: { w: chatWide, h: wideEditorH, file: '', line: 1, title: 'Source' },
      }, myId, myDevice),
    )
  } else if (variant === '2x2') {
    // 2x2 layout: four chats in a square (no document viewer).
    const gridChatW = columnW
    const gridChatH = Math.round((totalH - gap) / 2)
    shapes.push(
      panelShape('fleet-chat', {
        id: makeSlotId('chat-0'),
        x: anchorX + leftW + gap, y: anchorY,
        isLocked: false,
        props: { w: gridChatW, h: gridChatH, filter: filter1, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-chat', {
        id: makeSlotId('chat-1'),
        x: anchorX + leftW + gap + gridChatW + gap, y: anchorY,
        isLocked: false,
        props: { w: innerColumnW, h: gridChatH, filter: filter2, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-chat', {
        id: makeSlotId('chat-2'),
        x: anchorX + leftW + gap, y: anchorY + gridChatH + gap,
        isLocked: false,
        props: { w: gridChatW, h: gridChatH, filter: filter3, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-chat', {
        id: makeSlotId('chat-3'),
        x: anchorX + leftW + gap + gridChatW + gap, y: anchorY + gridChatH + gap,
        isLocked: false,
        props: { w: innerColumnW, h: gridChatH, filter: filter4, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
    )
  } else if (variant === '3-col') {
    shapes.push(
      panelShape('fleet-chat', {
        id: makeSlotId('chat-0'),
        x: anchorX + leftW + gap, y: anchorY,
        isLocked: false,
        props: { w: columnW, h: totalH, filter: filter1, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-chat', {
        id: makeSlotId('chat-1'),
        x: anchorX + leftW + gap + columnW + gap, y: anchorY,
        isLocked: false,
        props: { w: innerColumnW, h: rightChatH, filter: filter2, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-docview', {
        id: makeSlotId('docview'),
        x: anchorX + leftW + gap + columnW + gap, y: anchorY + rightChatH + gap,
        isLocked: false,
        props: { w: innerColumnW, h: docviewH, mode: 'manual', label: '', page: 1, yTop: 0, yBottom: 300, title: '', sources: '["ref"]' },
      }, myId, myDevice),
    )
  } else {
    const innerWide = innerColumnW
    const configuredWide = twoMarginSourceEditorW(columnW)
    // Horizontal decks keep every panel above the slide, including the source
    // editor. A lower band covers content when a slide grows downward. Vertical
    // flow still uses both side margins; horizontal flow puts the source beside
    // the other columns, with their bottom edges aligned above the deck.
    const rightChatX = flowAxis === 'x'
      ? anchorX + leftW + gap + innerWide + marginGap
      : docMaxRight + marginGap + dx
    const rightChatY = anchorY
    const sourceEditorH = Math.round((totalH - gap) * 0.58)
    const deckLibraryH = totalH - gap - sourceEditorH

    shapes.push(
      panelShape('fleet-chat', {
        id: makeSlotId('chat-0'),
        x: anchorX + leftW + gap, y: anchorY,
        isLocked: false,
        props: { w: innerWide, h: rightChatH, filter: filter1, trafficMode: defaultChatTrafficMode },
      }, myId, myDevice),
      panelShape('fleet-docview', {
        id: makeSlotId('docview'),
        x: anchorX + leftW + gap, y: anchorY + rightChatH + gap,
        isLocked: false,
        props: { w: innerWide, h: docviewH, mode: 'manual', label: '', page: 1, yTop: 0, yBottom: 300, title: '', sources: '["ref"]' },
      }, myId, myDevice),
      // Two-margin and Writing layouts: the far margin holds the source editor
      // above the deck library panel.
      panelShape('fleet-source-editor', {
        id: makeSlotId('source-editor'),
        x: rightChatX, y: rightChatY,
        isLocked: false,
        props: { w: configuredWide, h: sourceEditorH, file: '', line: 1, title: 'Source' },
      }, myId, myDevice),
      panelShape('fleet-deck-library', {
        id: makeSlotId('deck-library'),
        x: rightChatX, y: rightChatY + sourceEditorH + gap,
        isLocked: false,
        props: { w: configuredWide, h: deckLibraryH, sourceProject: '', sourceRevision: '', layout: 'tiles', showNotes: true, query: '' },
      }, myId, myDevice),
    )
  }
  // Skip, 2026-08-25, on which layouts declare lines: "for now like, just this
  // one." Every other variant places more than one panel, so the panel-to-panel
  // matcher already has a grid; add lines here when a layout wants a position
  // its panels do not already describe.
  return { shapes, dispatchHudReset: false, permanentGuides: [] }
}
