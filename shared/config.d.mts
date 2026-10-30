export interface ResolvedTldaEndpoint {
  http: string
  ws: string
}

export interface ResolvedTldaConfig {
  name: string
  database: ResolvedTldaEndpoint
  store: ResolvedTldaEndpoint
  licenseKey: string
  frontend?: 'tlda' | 'classroom'
}

export const hasTls: boolean
export function tlsPairReadable(certPath?: string, keyPath?: string): boolean
export function resolveConfig(config?: unknown): ResolvedTldaConfig
