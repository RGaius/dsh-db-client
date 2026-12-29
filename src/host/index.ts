import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import type { DbClientConfig } from '../shared/types.ts'
import { createDbClient, type DbClientServices } from './services/db-client.ts'
import { createDshHandler } from './api/dsh-handler.ts'

export const name = 'dsh-db-client'
export const inject = ['webServer']

/** Schemastery schema validated by the DSH Cordis loader. */
export const Config = z.object({
  defaultPageSize: z.number().step(1).min(1).max(500).default(100),
  maxRowsPerPage: z.number().step(1).min(1).max(500).default(500),
  maxOffset: z.number().step(1).min(0).default(10000),
  countThreshold: z.number().step(1).min(0).default(100000),
  metadataCacheTtlMs: z.number().step(1).min(0).default(60000),
  maxRows: z.number().step(1).min(1).default(500),
  timeoutMs: z.number().step(1).min(1000).default(30000),
  maxStatements: z.number().step(1).min(1).default(50),
  auditEnabled: z.boolean().default(true),
})

export interface DshWebServer {
  register(route: {
    auth?: 'required' | 'anonymous' | 'deny'
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

export interface DshHostContext {
  webServer: DshWebServer
  effect(callback: () => void | (() => void), label?: string): void
  on(event: 'dispose', callback: () => void): void
}

export function apply(ctx: DshHostContext, config: Partial<DbClientConfig> = {}): DbClientServices {
  const services = createDbClient(config)
  const webDir = fileURLToPath(new URL('./web/', import.meta.url))
  const handler = createDshHandler(services, webDir)

  ctx.effect(
    () => ctx.webServer.register({
      auth: 'required',
      kind: 'prefix',
      path: '/api/dsh-db-client',
      handler,
    }),
    'dsh-db-client: /api/dsh-db-client routes',
  )

  // Close physical driver sessions when the DSH plugin is disposed / hot-reloaded.
  ctx.on('dispose', () => {
    void services.engine.closeAll()
  })

  return services
}
