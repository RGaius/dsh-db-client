import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDbClient } from './services/db-client.ts'
import { createStandaloneHandler } from './api/dsh-handler.ts'

const port = Number(process.env.PORT ?? 3088)
const here = dirname(fileURLToPath(import.meta.url))
const builtWeb = resolve(here, '..', '..', 'lib', 'web')
const srcWeb = resolve(here, '..', 'web')
const webDir = existsSync(join(builtWeb, 'bundle.js')) ? builtWeb : srcWeb

const services = createDbClient({
  storageDir: process.env.DSH_DB_CLIENT_STORAGE,
})
const handler = createStandaloneHandler(services, webDir)

const server = createServer((req, res) => {
  void handler(req, res).catch((err: unknown) => {
    console.error('[dsh-db-client] request handler failed:', err)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: (err as Error).message }))
    } else if (!res.writableEnded) {
      res.end()
    } else {
      res.destroy()
    }
  })
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[dsh-db-client] 独立服务已启动: http://127.0.0.1:${port}`)
  console.log(`[dsh-db-client] 存储目录: ${services.config.storageDir}`)
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void services.engine.closeAll().finally(() => server.close(() => process.exit(0)))
  })
}
