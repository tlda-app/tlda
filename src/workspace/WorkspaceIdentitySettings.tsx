import { useState, useCallback } from 'react'
import { useFleetIdentity } from '../fleet-data-adapter'
import { PrefSubsection } from '../panels/PrefsTab'

export function WorkspaceIdentitySettings() {
  const { name, login, register } = useFleetIdentity()
  const [val, setVal] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const switchTo = useCallback(async () => {
    const n = val.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (!n) { setErr('Enter a name (letters, numbers, dashes)'); return }
    setBusy(true); setErr(null)
    try {
      await login(n)
      setVal('')
    } catch {
      try { await register(n); setVal('') }
      catch (e2) { setErr((e2 as Error).message) }
    } finally {
      setBusy(false)
    }
  }, [val, login, register])

  return <PrefSubsection title="User">
    <div style={{ fontSize: 11, marginBottom: 4 }}>
      You are <strong>{name || '(none)'}</strong>
    </div>
    <div className="prefs-num-row">
      <input
        className="prefs-num"
        style={{ width: 120, textAlign: 'left' }}
        placeholder="switch to..."
        value={val}
        onChange={e => setVal(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') switchTo() }}
      />
      <button className="prefs-btn" onClick={switchTo} disabled={busy}>
        {busy ? '...' : 'Switch'}
      </button>
    </div>
    {err && <div style={{ fontSize: 10, color: '#b91c1c', marginTop: 2 }}>{err}</div>}
  </PrefSubsection>
}
