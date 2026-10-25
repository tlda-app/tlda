import type * as XtermModule from 'xterm'
import { lazyModule, useLazyModule } from '../lazyModule'

// xterm is 0.28 MB of the main chunk and only a terminal needs it, so it loads
// on first use. Components render their terminal only once the module is here,
// which keeps their setup effects synchronous: output that arrives as the
// socket opens always has a terminal to land in.
export const xtermModule = lazyModule<typeof XtermModule>(() => import('xterm'))

export function useXterm() {
  const { mod, error, retry } = useLazyModule(xtermModule)
  return { xterm: mod, error, retry }
}
