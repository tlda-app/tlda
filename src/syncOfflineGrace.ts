import { useEffect, useState } from 'react'

export const SYNC_OFFLINE_BADGE_GRACE_MS = 4000

export interface SyncStatusLike {
  status?: string | null
  connectionStatus?: string | null
}

export function isSyncRemotelyOffline(state: SyncStatusLike | null | undefined): boolean {
  return state?.status === 'synced-remote' && state?.connectionStatus === 'offline'
}

export interface SyncOfflineGraceOptions {
  graceMs?: number
  onChange?: (showOfflineBadge: boolean) => void
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void
}

export function createSyncOfflineGraceController(options: SyncOfflineGraceOptions = {}) {
  const graceMs = options.graceMs ?? SYNC_OFFLINE_BADGE_GRACE_MS
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms))
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id))
  let timer: ReturnType<typeof setTimeout> | null = null
  let visible = false

  const setVisible = (next: boolean) => {
    if (visible === next) return
    visible = next
    options.onChange?.(visible)
  }

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  return {
    get showOfflineBadge() {
      return visible
    },
    update(state: SyncStatusLike | null | undefined): boolean {
      if (isSyncRemotelyOffline(state)) {
        if (!visible && timer === null) {
          timer = setTimer(() => {
            timer = null
            setVisible(true)
          }, graceMs)
        }
      } else {
        cancelTimer()
        setVisible(false)
      }
      return visible
    },
    dispose() {
      cancelTimer()
    },
  }
}

export function useSyncOfflineBadge(
  storeWithStatus: SyncStatusLike,
  graceMs: number = SYNC_OFFLINE_BADGE_GRACE_MS,
): boolean {
  const offline = isSyncRemotelyOffline(storeWithStatus)
  const [offlineReachedGrace, setOfflineReachedGrace] = useState(false)

  useEffect(() => {
    if (!offline) return
    const controller = createSyncOfflineGraceController({
      graceMs,
      onChange: setOfflineReachedGrace,
    })
    controller.update({ status: 'synced-remote', connectionStatus: 'offline' })
    return () => {
      controller.dispose()
      setOfflineReachedGrace(false)
    }
  }, [offline, graceMs])

  return offline && offlineReachedGrace
}
