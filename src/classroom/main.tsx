// First import, for the reason src/main.tsx gives: it reports uncaught faults
// to the configured back end before the rest of the module graph can throw.
import '../crashBeacon'
import { createRoot } from 'react-dom/client'
import { installClassroomTransport } from './privateTransport'
import { ClassroomApp } from './ClassroomApp'
import 'tldraw/tldraw.css'
import '../tldrawChrome.css'
import './ClassroomApp.css'

// This entry initializes no writing/fleet/operator service.
installClassroomTransport()
createRoot(document.getElementById('root')!).render(<ClassroomApp />)
