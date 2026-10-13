export interface MeasuredGeometryWritePermission {
  permissionKnown: boolean
  mayWrite: boolean
}

export function createMeasuredGeometryWriter() {
  let pendingWrite: { write: () => void; onDenied?: () => void } | null = null

  const resolve = (permission: MeasuredGeometryWritePermission): boolean => {
    if (!permission.permissionKnown) return false
    const pending = pendingWrite
    pendingWrite = null
    if (!pending) return false
    if (!permission.mayWrite) {
      pending.onDenied?.()
      return false
    }
    pending.write()
    return true
  }

  return {
    report(permission: MeasuredGeometryWritePermission, write: () => void, onDenied?: () => void): boolean {
      if (!permission.permissionKnown) {
        pendingWrite = { write, onDenied }
        return false
      }
      pendingWrite = null
      if (!permission.mayWrite) {
        onDenied?.()
        return false
      }
      write()
      return true
    },
    resolve,
  }
}
