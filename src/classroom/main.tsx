import { createRoot } from 'react-dom/client'
import { installClassroomTransport } from './privateTransport'
import { ClassroomApp } from './ClassroomApp'
import 'tldraw/tldraw.css'
import './ClassroomApp.css'

// This entry initializes no writing/fleet/operator service.
installClassroomTransport()
createRoot(document.getElementById('root')!).render(<ClassroomApp />)
