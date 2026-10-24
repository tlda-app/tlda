import { createContext, useContext } from 'react'

// UI activation, not authorization. StudentWork supplies its resolved classroom
// role; ordinary editors retain their existing behavior and server auth gates.
export const WorkshopEffectsContext = createContext(true)
export const useWorkshopEffects = () => useContext(WorkshopEffectsContext)
