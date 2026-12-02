// FIRST IMPORT, and it has to be, as a side-effecting import rather than a call.
// ES imports are HOISTED — every import in this file is evaluated before any
// statement in its body — so `installCrashBeacon()` written between the imports
// would run after `App.tsx` had already been evaluated, and would miss anything
// thrown while App's module graph was still loading. That is exactly the class
// that takes the whole page down before a boundary or a batched log can exist.
// Import order is the only thing that sequences this, which is why
// `./frame-probe` below is written the same way.
import './crashBeacon'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './frame-probe'  // perf-probe frame timing (inactive unless ?perf=1)
import App from './App.tsx'
import { installAppShellFreshnessProbe } from './appShellFreshness'
import { installFleetWebNotifications, installUnreadAppBadge } from './fleet-data-adapter'
import { installSelfProfiler } from './selfProfiler'
import { log } from './logger'
import { setRecordingLogger } from './recording/recorder'
import { setStickyTranscriber } from './sticky/stickySession'
import { captureRecordingTranscript } from './recording/recordingTranscript'
import { subscribeRecordingTranscript } from './voice.mjs'
import { getPref } from './preferences'
import { setSocketTransitionContext } from './socketTransitions.mjs'
import { readPerfContext } from './livePerfViewer'
import { installEditableFocusLog } from './editableFocusLog'

setSocketTransitionContext(readPerfContext)
setRecordingLogger(log)
setStickyTranscriber(start => captureRecordingTranscript(start, subscribeRecordingTranscript, getPref('voice-finalize-wait-ms')))

// Always-on stack sampling. Unlike `./frame-probe` above this needs no flag: it
// is the instrument that answers "what was the main thread doing" without
// anyone having decided in advance what to time.
//
// It starts here in the body rather than as a side-effecting import, so unlike
// `./crashBeacon` it does NOT cover App's own module evaluation — hoisting puts
// every import before this line. That window is startup, which is a separate
// question from the hours-long session this is built for, and `perf-probe` has
// a 'startup' probe for it. Stated because the gap is invisible otherwise.
installSelfProfiler()

// High-res display compensation: macOS "More Space" gives huge CSS viewports
// where CSS pixels are physically tiny (retina display + lots of CSS px = small UI).
// Detection is binary: retina (devicePixelRatio >= 2) AND wide CSS viewport
// (>= 2560px). When true, toggle .hires class and set --hires-scale to a fixed
// 1.5x. CSS rules under .hires bump our chrome's font-size/width/height/padding
// directly via calc(... * var(--hires-scale)) — no `zoom` (which breaks tldraw
// pointer math on draggable elements like sliders).
{
  function updateHiresScale() {
    const isHires = window.devicePixelRatio >= 2 && screen.width >= 2560
    if (isHires) {
      document.documentElement.classList.add('hires')
      document.documentElement.style.setProperty('--hires-scale', '1.5')
    } else {
      document.documentElement.classList.remove('hires')
      document.documentElement.style.removeProperty('--hires-scale')
    }
  }
  updateHiresScale()
  // Re-check when window moves to a different monitor
  window.addEventListener('resize', updateHiresScale)
}

// Global mousemove class — visible while cursor is moving, fades after 1.5s idle
{
  let timer: ReturnType<typeof setTimeout>
  window.addEventListener('mousemove', () => {
    document.documentElement.classList.add('mousemove')
    clearTimeout(timer)
    timer = setTimeout(() => document.documentElement.classList.remove('mousemove'), 1500)
  })
}

// Automated browsers (playwright, etc.) get a forced dark theme, camera-link
// OFF. Avoids two concrete failure modes:
//   1. White-themed playwright windows flash on the user's screen at night
//   2. The agent's pan/zoom hijacks the human's view via the camera-link sync
// Detection: navigator.webdriver OR ?pw=1 in the URL. playwright-mcp sets
// --disable-features=AutomationControlled which hides the webdriver flag, so
// the URL param is the reliable signal; agents must add &pw=1 to their URLs.
{
  const url = new URL(window.location.href)
  const isAuto = (navigator as any).webdriver || url.searchParams.get('pw') === '1'
  const cameraLinkOverride = url.searchParams.get('cameraLink')
  if (isAuto && cameraLinkOverride !== '1') {
    try {
      localStorage.setItem('tlda-theme', 'fog-dark')
      localStorage.setItem('tlda-camera-linked', 'false')
    } catch { /* localStorage may be unavailable */ }
  }
}

installAppShellFreshnessProbe()
installEditableFocusLog()
installUnreadAppBadge()
installFleetWebNotifications()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
