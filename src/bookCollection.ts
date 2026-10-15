import type { BookMember } from './BookContext'
import type { DocConfig } from './pageSource'

export function resolveBookMembers(names: string[], manifest: Record<string, DocConfig>): BookMember[] {
  return names
    .map(key => {
      const memberConfig = manifest[key]
      if (!memberConfig) return null
      return {
        key,
        name: memberConfig.name || key,
        format: memberConfig.format,
        renderedFormat: memberConfig.renderedFormat,
        pages: memberConfig.pages,
        basePath: memberConfig.basePath,
        ...((memberConfig as any).sessionAt && { sessionAt: (memberConfig as any).sessionAt }),
      }
    })
    .filter((m): m is BookMember => m !== null)
}
