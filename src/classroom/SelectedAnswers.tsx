import { useEffect, useState, useSyncExternalStore } from 'react'
import { react, type Editor } from 'tldraw'
import { AnswerPane } from './AnswerPane'
import type { ActiveMarkingPair } from './useSolutionChapterMarking'
import { getStickySession, subscribeStickySession } from '../sticky/stickySession'

/** Read the selected answers without starting a marking recording. */
export function SelectedAnswers({ pairs, editor, projectName }: {
  pairs: ActiveMarkingPair[]
  editor: Editor
  projectName: string
}) {
  const sticky = useSyncExternalStore(subscribeStickySession, getStickySession)
  // A marking sticky carries its own answer copy while it is being written.
  if (sticky.doc === projectName && sticky.status !== 'idle') return null
  return pairs.map(pair => <SelectedAnswer
    key={`${pair.wrapper.ownerDocument.URL}:${pair.exerciseId}`}
    pair={pair}
    editor={editor}
    marked={pair === pairs[pairs.length - 1]}
  />)
}

function SelectedAnswer({ pair, editor, marked }: {
  pair: ActiveMarkingPair
  editor: Editor
  marked: boolean
}) {
  const [placement, setPlacement] = useState<{
    bounds: { left: number; top: number; width: number; height: number }
    scale: number
  } | null>(null)

  useEffect(() => {
    const wrapper = pair.wrapper
    const iframe = wrapper.ownerDocument.defaultView?.frameElement
    if (!(iframe instanceof HTMLIFrameElement)) return
    let animation = 0
    const measure = () => {
      animation = 0
      const solution = wrapper.querySelector<HTMLElement>(':scope > .callout-solution')
      if (!wrapper.isConnected || !solution || !iframe.offsetWidth) {
        setPlacement(null)
        return
      }
      const frame = iframe.getBoundingClientRect()
      const rect = solution.getBoundingClientRect()
      const scale = frame.width / iframe.offsetWidth
      if (!(scale > 0) || !rect.width) {
        setPlacement(null)
        return
      }
      const next = {
        bounds: {
          left: frame.left + (iframe.clientLeft + rect.right + 24) * scale,
          top: frame.top + (iframe.clientTop + rect.top) * scale,
          width: rect.width * scale,
          height: 0,
        },
        scale,
      }
      setPlacement(current => current?.scale === next.scale
        && current.bounds.left === next.bounds.left
        && current.bounds.top === next.bounds.top
        && current.bounds.width === next.bounds.width ? current : next)
    }
    const schedule = () => {
      if (!animation) animation = window.requestAnimationFrame(measure)
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(wrapper)
    resize.observe(iframe)
    resize.observe(editor.getContainer())
    const stopCamera = react('place selected answer beside solution', () => {
      editor.getCamera()
      schedule()
    })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    measure()
    return () => {
      stopCamera()
      resize.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      if (animation) window.cancelAnimationFrame(animation)
    }
  }, [pair.wrapper, editor])

  if (!placement) return null
  return <AnswerPane
    markup={pair.answerMarkup}
    chapter={pair.wrapper.ownerDocument}
    bounds={placement.bounds}
    scale={placement.scale}
    marked={marked}
  />
}
