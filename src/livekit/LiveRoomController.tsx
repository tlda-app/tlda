import { useEffect, useSyncExternalStore, type ComponentType } from 'react'
import type { Editor } from 'tldraw'
import { lazyModule, useLazyModule, type LazyModule } from '../lazyModule'
import { getLiveSession, leaveLiveSession, liveRoomLoadingRuntime, setLiveRuntime, subscribeLiveSession } from './liveSession'

type LiveRoomAudioProps = { projectName: string, editor: Editor }
type LiveRoomAudioModule = { LiveRoomAudio: ComponentType<LiveRoomAudioProps> }

// livekit-client is 0.55 MB of the main chunk and only a live room uses it. The
// controller renders nothing and owns the room, so it loads when someone joins,
// and stays mounted until the call has wound down to idle. While it downloads
// the session reads as connecting. A failed download is the join failure the
// voice control already shows, with the intent cleared so joining again
// retries the download.
const liveRoomAudioModule: LazyModule<LiveRoomAudioModule> =
  lazyModule(() => import('./LiveRoomAudio'))

export function LiveRoomController({ module = liveRoomAudioModule, ...props }: LiveRoomAudioProps & { module?: LazyModule<LiveRoomAudioModule> }) {
  const session = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const { mod, error } = useLazyModule(module, session.intent)
  useEffect(() => {
    if (mod) return
    const next = liveRoomLoadingRuntime(session, error)
    if (next.leave) leaveLiveSession()
    if (next.runtime) setLiveRuntime(next.runtime)
  }, [mod, error, session])
  if (!mod || (!session.intent && session.status === 'idle')) return null
  return <mod.LiveRoomAudio {...props} />
}
