import { useLayoutEffect, useRef, type MutableRefObject } from 'react'
import { createHtmlFrameController } from '../htmlFrameUpdate'

export function HtmlPageFrame({ url, title, active, frameRef, onCommit, onError, onDispose, isFailed }: {
  url: string
  title: string
  active: boolean
  frameRef: MutableRefObject<HTMLIFrameElement | null>
  onCommit: (delta: number) => void
  onError: (url: string, error: string) => void
  onDispose: (frame: HTMLIFrameElement) => void
  isFailed: (frame: HTMLIFrameElement) => boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const controller = useRef<ReturnType<typeof createHtmlFrameController> | null>(null)
  const latest = useRef({ url, title, active, onCommit, onError, onDispose, frameRef, isFailed })
  latest.current = { url, title, active, onCommit, onError, onDispose, frameRef, isFailed }
  useLayoutEffect(() => {
    const instance = createHtmlFrameController(host.current!, {
      isFailed: frame => latest.current.isFailed(frame),
      anchorY: frame => {
        const rect = frame.getBoundingClientRect()
        const scale = rect.width / Math.max(1, frame.clientWidth)
        return Math.max(0, (Math.max(48, rect.top) - rect.top) / Math.max(0.001, scale))
      },
      onCommit: (frame, delta) => {
        frame.title = latest.current.title
        frame.style.pointerEvents = latest.current.active ? 'auto' : 'none'
        latest.current.frameRef.current = frame
        latest.current.onCommit(delta)
      },
      onError: (failedUrl, error) => latest.current.onError(failedUrl, error),
    })
    controller.current = instance
    void instance.setUrl(latest.current.url)
    return () => {
      const frame = instance.getFrame()
      instance.dispose()
      if (frame) latest.current.onDispose(frame)
      latest.current.frameRef.current = null
      controller.current = null
    }
  }, [])
  useLayoutEffect(() => { void controller.current?.setUrl(url) }, [url])
  useLayoutEffect(() => {
    const frame = controller.current?.getFrame()
    if (frame) { frame.title = title; frame.style.pointerEvents = active ? 'auto' : 'none' }
  }, [active, title])
  return <div ref={host} style={{ position: 'relative', width: '100%', height: '100%' }} />
}
