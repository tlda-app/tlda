// First import, for the reason src/main.tsx gives: it reports uncaught faults
// to the configured back end before the rest of the module graph can throw.
import '../crashBeacon'
import { createRoot } from 'react-dom/client'
import { installClassroomTransport } from './privateTransport'
import { ClassroomApp } from './ClassroomApp'
import { PaperReader } from './PaperReader'
import { ACTIVE_CONFIG } from '../activeConfig'
import 'tldraw/tldraw.css'
import '../tldrawChrome.css'
import './ClassroomApp.css'

// This entry initializes no writing/fleet/operator service. A published paper
// is read signed-out from its own files, so it installs no Classroom session.
if (ACTIVE_CONFIG.publication === 'paper') createRoot(document.getElementById('root')!).render(<PaperReader />)
else {
  installClassroomTransport()
  createRoot(document.getElementById('root')!).render(<ClassroomApp />)
}
