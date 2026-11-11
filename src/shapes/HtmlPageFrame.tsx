import { useLayoutEffect, useRef, type MutableRefObject } from 'react'
import { createHtmlFrameController, type FrameAddress } from '../htmlFrameUpdate'

export function HtmlPageFrame({ url, title, active, frameRef, onCommit, onError, onDispose, isFailed, address, onStaging }: {
  url: string
  title: string
  active: boolean
  frameRef: MutableRefObject<HTMLIFrameElement | null>
  onCommit: (swapped: boolean) => void
  onError: (url: string, error: string) => void
  onDispose: (frame: HTMLIFrameElement) => void
  isFailed: (frame: HTMLIFrameElement) => boolean
  address?: (url: string) => FrameAddress | null
  onStaging?: (preparing: boolean, outgoing: HTMLIFrameElement) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const controller = useRef<ReturnType<typeof createHtmlFrameController> | null>(null)
  const latest = useRef({ url, title, active, onCommit, onError, onDispose, frameRef, isFailed, address, onStaging })
  latest.current = { url, title, active, onCommit, onError, onDispose, frameRef, isFailed, address, onStaging }
  useLayoutEffect(() => {
    const instance = createHtmlFrameController(host.current!, {
      isFailed: frame => latest.current.isFailed(frame),
      address: nextUrl => latest.current.address?.(nextUrl) ?? null,
      onStaging: (preparing, outgoing) => latest.current.onStaging?.(preparing, outgoing),
      onCommit: (frame, swapped) => {
        frame.title = latest.current.title
        frame.style.pointerEvents = latest.current.active ? 'auto' : 'none'
        latest.current.frameRef.current = frame
        latest.current.onCommit(swapped)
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
