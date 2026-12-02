import { useEffect, useState } from 'react'
// @ts-ignore — vanilla JS module
import { chooseVoiceInput, preferredVoiceInput, subscribeVoiceInput, voiceInputObservation } from '../voice.mjs'

export function VoiceMicrophonePicker({ browserManaged }: { browserManaged: boolean }) {
  const [selected, setSelected] = useState(preferredVoiceInput)
  const [capture, setCapture] = useState(voiceInputObservation)
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([])
  const [access, setAccess] = useState('')

  useEffect(() => {
    const media = navigator.mediaDevices
    let revision = 0
    async function refresh() {
      const turn = ++revision
      setSelected(preferredVoiceInput())
      setCapture(voiceInputObservation())
      try {
        const devices = await media.enumerateDevices()
        if (turn !== revision) return
        // "default" follows system routing. It is represented by the first option.
        const exposed = devices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
        setInputs(exposed)
        if (exposed.length) {
          setAccess('')
          return
        }
        let permission
        try { permission = (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state } catch {}
        if (turn !== revision) return
        setAccess(permission === 'denied' ? 'Microphone permission denied.' : permission === 'granted'
          ? 'The browser lists no individual microphones.' : 'Start dictation to grant microphone access.')
      } catch {
        if (turn !== revision) return
        setInputs([])
        setAccess('The browser could not list microphones.')
      }
    }
    void refresh()
    const unsubscribe = subscribeVoiceInput(refresh)
    media?.addEventListener('devicechange', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      revision++
      unsubscribe()
      media?.removeEventListener('devicechange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  const active = capture.active
  const activeName = active && (active.label || inputs.find(d => d.deviceId === active.id)?.label || 'Browser did not report a name')

  return <>
    <select aria-label="Dictation microphone" className="prefs-select prefs-microphone-select" value={selected} disabled={browserManaged && !selected} onChange={e => chooseVoiceInput(e.target.value)}>
      <option value="">System default</option>
      {selected && !inputs.some(d => d.deviceId === selected) && <option value={selected}>Saved microphone (not listed)</option>}
      {inputs.map((d, i) => <option key={d.deviceId} value={d.deviceId} disabled={browserManaged}>{d.label || `Microphone ${i + 1}`}</option>)}
    </select>
    <div role="status" className="prefs-section-summary prefs-microphone-status">
      {browserManaged
        ? <div>Browser dictation uses System default and cannot report the active input.{selected && ' Choose System default or use Deepgram with your saved microphone.'}</div>
        : <div>Active input · {activeName || 'None'}</div>}
      {!browserManaged && capture.active && <div>Changes apply to the next dictation.</div>}
      {capture.savedForTabOnly && <div>Saved for this tab only.</div>}
      {capture.fallback && <div>{capture.fallback}</div>}
      {capture.error && <div>{capture.error}</div>}
      {!browserManaged && access && <div>{access}</div>}
    </div>
  </>
}
