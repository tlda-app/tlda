/**
 * The real chat, on a surface that has no canvas shape behind it.
 *
 * Two places in this app used to carry their own chat: the project index, and
 * the inbox's thread view. Each was a second render loop over the same
 * `renderChatLine` the panel uses, with its own cut-down scroll model and a bare
 * composer. Everything the panel does around those renderers — earlier history,
 * folds, thread and operation cards, image retry, linkified references, filter
 * modes, the unread rail — neither had, because each was a different
 * implementation rather than a different configuration.
 *
 * Skip, 2026-08-25, on the inbox: "rn the like, inbox chat is kind of a lesser
 * thing ... let's just have a proper chat in the inbox. same exact thing; normal
 * chat when you click into a thread. normal chat composer, all that. that way
 * like, the inbox is kind of a reasonable stand-alone tool."
 *
 * This renders `FleetChatMounted`, the same component the canvas shape renders,
 * inside an index editor. The chat asks its editor for the things a panel needs
 * and gets real answers for its own state and deliberate nothing for the canvas.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorContext, TldrawUiToastsProvider, useValue } from 'tldraw'
import { FleetChatMounted } from '../shapes/FleetChatShape'
import type { PanelMaximizeControl } from '../shapes/FleetPanelChrome'
import { asEditorContextValue, createIndexEditor, type IndexEditorShape } from './index-editor'
import { useFleetIdentity } from '../fleet-data-adapter'
import { isPhoneScreen } from '../phoneViewport'
// @ts-ignore — vanilla JS module
import { getDeviceId } from './fleet-data.mjs'

type ChatFilter = [string, string][][]

/**
 * Each mount is its own panel with its own state, so it gets its own shape id.
 * Two of these on one page — an index chat and an inbox thread — must not share
 * a filter because they happen to share a component.
 */
function panelShapeId(panelKey: string) {
  return `shape:standalone-chat:${panelKey}`
}

function standaloneChatShape(
  id: string,
  filter: ChatFilter,
  trafficMode: 'normal' | 'quiet' | 'chat' = 'normal',
): IndexEditorShape {
  return {
    id,
    type: 'fleet-chat',
    x: 0,
    y: 0,
    // Size arrives from the container measurement below; ownership arrives with
    // identity. Both are written once they are known rather than guessed here.
    props: { w: 0, h: 0, filter, trafficMode, userId: '', deviceId: '' },
  }
}

type StandaloneChatProps = {
  filter: ChatFilter
  trafficMode?: 'normal' | 'quiet' | 'chat'
  onFilterCommit?: (filter: ChatFilter) => void
  className?: string
  /** Distinguishes one panel's state from another's. See panelShapeId. */
  panelKey?: string
  maximize?: PanelMaximizeControl
}

export function IndexChatPanel(props: Pick<StandaloneChatProps, 'filter' | 'trafficMode' | 'onFilterCommit'>) {
  const [maximized, setMaximized] = useState(false)
  // On a phone the maximized chat keeps clear of the notch and home indicator,
  // and the voice HUD moves from over the composer to just below the header.
  // A phone by its screen, which the keyboard and rotation do not change, so
  // a tablet whose keyboard is up when Maximize is tapped is still a tablet.
  const phone = maximized && isPhoneScreen()
  const slot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!maximized) return
    const viewport = window.visualViewport
    const style = slot.current!.style
    const root = document.documentElement.style
    const measure = () => {
      if (!viewport) return
      style.setProperty('--index-chat-left', viewport.offsetLeft + 'px')
      style.setProperty('--index-chat-top', viewport.offsetTop + 'px')
      style.setProperty('--index-chat-width', viewport.width + 'px')
      style.setProperty('--index-chat-height', viewport.height + 'px')
      if (!phone) return
      // Below the visual viewport sits the keyboard when it is open, which
      // already covers the home indicator's inset. Where the keyboard resizes
      // the layout viewport instead (Android, interactive-widget=
      // resizes-content), this reads 0 and the inset is still kept.
      style.setProperty('--index-chat-below', Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height) + 'px')
      const log = slot.current!.querySelector('.fleet-chat-log')
      if (log) root.setProperty('--index-chat-hud-top', Math.round(log.getBoundingClientRect().top) + 6 + 'px')
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) setMaximized(false)
    }
    measure()
    viewport?.addEventListener('resize', measure)
    viewport?.addEventListener('scroll', measure)
    window.addEventListener('keydown', escape)
    return () => {
      viewport?.removeEventListener('resize', measure)
      viewport?.removeEventListener('scroll', measure)
      window.removeEventListener('keydown', escape)
      root.removeProperty('--index-chat-hud-top')
    }
  }, [maximized, phone])

  // The slot stays in the index layout so expanding its child never changes
  // the page's scroll range. The editor and its chat stay mounted in place.
  return <div ref={slot} className={`index-top-chat${maximized ? ' index-chat-maximized' : ''}${phone ? ' index-chat-phone' : ''}`}>
    <StandaloneChatPanel {...props} panelKey="index" maximize={{ maximized, toggle: () => setMaximized(value => !value) }} />
  </div>
}

export function StandaloneChatPanel({
  filter,
  trafficMode = 'normal',
  onFilterCommit,
  className,
  panelKey = 'index',
  maximize,
}: StandaloneChatProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const identity = useFleetIdentity()
  const shapeId = useMemo(() => panelShapeId(panelKey), [panelKey])
  const onFilterCommitRef = useRef(onFilterCommit)
  useLayoutEffect(() => {
    onFilterCommitRef.current = onFilterCommit
  }, [onFilterCommit])
  // eslint-disable-next-line react-hooks/refs -- the editor callback reads the ref only on a later shape update
  const [editor] = useState(() => createIndexEditor(
    [standaloneChatShape(panelShapeId(panelKey), filter, trafficMode)],
    (_shape, update) => {
      if (!Object.prototype.hasOwnProperty.call(update.props ?? {}, 'filter')) return
      onFilterCommitRef.current?.(update.props?.filter as ChatFilter)
    },
  ))

  // The panel sizes itself from its shape's w/h, which on the canvas is the box
  // you dragged. Here the box is the DOM element, so the element's size IS the
  // shape's size and the chat lays out against its container the way it lays out
  // against its frame.
  //
  // The element must also be a positioning context, which `.standalone-chat-panel`
  // makes it. tldraw's HTMLContainer is `position: absolute; top: 0; left: 0`,
  // and with a static wrapper it resolves against the page instead — measured on
  // the deployed index page, the chat drew at viewport x=0 while its box sat
  // centred at x=462, and `overflow: hidden` could not clip it because the
  // containing block was outside. Skip: "index page chat is like, working great
  // but not where the old shitty one was".
  useEffect(() => {
    const element = containerRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    // clientWidth/clientHeight, not getBoundingClientRect: the wrapper has a
    // border, and the panel has to fit inside it rather than over it.
    const apply = () => {
      editor.updateShape({
        id: shapeId,
        props: { w: element.clientWidth, h: element.clientHeight },
      })
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(element)
    return () => observer.disconnect()
  }, [editor, shapeId])

  // Maximize and Restore change the element's size in the same commit. The
  // observer above would report it only after layout, and for that one pass
  // the chat would draw at its old size without the maximized header, a
  // height it never really has. The log clamps its position to that height's
  // tail, and Restore loses the row it was returning to. So the new size is
  // written here, before anything observes the old one.
  const maximized = maximize?.maximized
  useLayoutEffect(() => {
    const element = containerRef.current
    if (!element) return
    editor.updateShape({ id: shapeId, props: { w: element.clientWidth, h: element.clientHeight } })
  }, [editor, shapeId, maximized])

  // Picking an agent on the index sets the chat's filter — the same value the
  // filter pane writes, through the same path, so choosing an agent and editing
  // the filter by hand cannot end up as two sources of truth.
  // Keyed on the serialised filter rather than the array, which is a fresh
  // object every render — and read back out of the key, so the effect has no
  // dependency it does not declare.
  const filterKey = JSON.stringify(filter)
  useEffect(() => {
    if (JSON.stringify(editor.getShape(shapeId)?.props.filter) === filterKey) return
    editor.updateShape({ id: shapeId, props: { filter: JSON.parse(filterKey), trafficMode } })
  }, [editor, shapeId, filterKey, trafficMode])
  useEffect(() => {
    editor.updateShape({ id: shapeId, props: { trafficMode } })
  }, [editor, shapeId, trafficMode])

  // Identity arrives after login and ownership checks in the chat read it off
  // the shape, so it is written when it lands rather than guessed at mount.
  useEffect(() => {
    if (!identity.id) return
    editor.updateShape({
      id: shapeId,
      props: { userId: identity.id, deviceId: getDeviceId() || '' },
    })
  }, [editor, shapeId, identity.id])

  const shape = useValue('standalone-chat-shape', () => editor.getShape(shapeId), [editor, shapeId])
  const contextValue = useMemo(() => asEditorContextValue(editor), [editor])

  return (
    <div ref={containerRef} className={`standalone-chat-panel${className ? ` ${className}` : ''}`}>
      {shape && (
        <EditorContext.Provider value={contextValue}>
          <TldrawUiToastsProvider>
            <FleetChatMounted shape={shape} maximize={maximize} />
          </TldrawUiToastsProvider>
        </EditorContext.Provider>
      )}
    </div>
  )
}
