import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import type { DbClientServices } from '../services/db-client.ts'
import { createApiHandler } from './routes.ts'

const BASE = '/api/dsh-db-client'
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

async function serveStatic(webDir: string, req: IncomingMessage, res: ServerResponse, rel: string): Promise<void> {
  const cleaned = rel.replace(/^\/+/, '') || 'index.html'
  const file = resolve(webDir, cleaned)
  if (!file.startsWith(webDir + sep) && file !== resolve(webDir, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return
  }
  try {
    const data = await readFile(file)
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': data.length,
    })
    res.end(data)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  }
}

function failSafe(res: ServerResponse, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  try {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: message }))
    } else if (!res.writableEnded) {
      res.end()
    } else {
      res.destroy()
    }
  } catch {
    res.destroy()
  }
}

/**
 * Combined handler for the DSH `webServer` prefix route `/api/dsh-db-client`.
 * `/ui` and `/ui/*` serve the database client SPA (embedded in the left main panel iframe),
 * everything else is the JSON API.
 */
export function createDshHandler(services: DbClientServices, webDir: string) {
  const api = createApiHandler(services)
  const root = resolve(webDir)
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      const path = url.pathname
      if (path === `${BASE}/ui` || path === `${BASE}/ui/` || path.startsWith(`${BASE}/ui/`)) {
        await serveStatic(root, req, res, path.slice(`${BASE}/ui`.length))
        return
      }
      await api(req, res)
    } catch (err) {
      failSafe(res, err)
    }
  }
}

/** Standalone mode serves the database client SPA from `/` and the API under `/api/dsh-db-client`. */
export function createStandaloneHandler(services: DbClientServices, webDir: string) {
  const api = createApiHandler(services)
  const root = resolve(webDir)
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname.startsWith(`${BASE}/`)) {
        await api(req, res)
        return
      }
      await serveStatic(root, req, res, url.pathname)
    } catch (err) {
      failSafe(res, err)
    }
  }
}
