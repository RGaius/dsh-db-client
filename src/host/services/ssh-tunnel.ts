import { createServer, type Server, type Socket } from 'node:net'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { Client } from 'ssh2'
import { t } from '../i18n.ts'

export interface SshTunnelConfig {
  host: string
  port?: number
  username?: string
  password?: string
  privateKeyPath?: string
  passphrase?: string
  connectTimeout?: number
  /** 期望的跳板机主机密钥 SHA256 指纹（base64，可带 SHA256: 前缀）；留空则不做校验 */
  hostKeyFingerprint?: string
}

/** SHA256 主机密钥指纹（base64 无填充，与 `ssh-keygen -lf` 输出一致） */
export function sshHostKeyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

/** 比较主机密钥与期望指纹，忽略 SHA256: 前缀、等号填充与首尾空白 */
export function hostKeyMatches(key: Buffer, expected: string): boolean {
  const want = expected.trim().replace(/^SHA256:/i, '').replace(/=+$/, '')
  return Boolean(want) && sshHostKeyFingerprint(key) === want
}

export interface SshTunnel {
  host: string
  port: number
  close(): Promise<void>
}

/** Opens a local 127.0.0.1 TCP forwarder backed by an SSH `direct-tcpip` channel. */
export async function createSshTunnel(
  cfg: SshTunnelConfig,
  targetHost: string,
  targetPort: number,
): Promise<SshTunnel> {
  const timeout = cfg.connectTimeout ?? 10000
  const client = new Client()
  const sockets = new Set<Socket>()
  let server: Server | undefined
  let closed = false
  let onEarlyError: ((err: Error) => void) | undefined

  const shutdown = (): void => {
    if (closed) return
    closed = true
    for (const s of sockets) s.destroy()
    server?.close()
  }
  // Persistent error listener: an SSH disconnect after 'ready' must never become
  // an uncaught 'error' event that crashes the DSH Node process.
  client.on('error', err => {
    onEarlyError?.(err)
    shutdown()
  })

  const expectedFingerprint = cfg.hostKeyFingerprint?.trim()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      onEarlyError = undefined
      shutdown()
      reject(new Error(t('err.sshTunnelTimeout')))
    }, timeout)
    onEarlyError = err => { clearTimeout(timer); onEarlyError = undefined; reject(err) }
    client.once('ready', () => { clearTimeout(timer); onEarlyError = undefined; resolve() })
    client.connect({
      host: cfg.host,
      port: cfg.port ?? 22,
      username: cfg.username || 'root',
      password: cfg.password || undefined,
      privateKey: cfg.privateKeyPath ? readFileSync(cfg.privateKeyPath) : undefined,
      passphrase: cfg.passphrase || undefined,
      readyTimeout: timeout,
      // 配置了指纹时校验跳板机主机密钥，防止中间人攻击；未配置保持原有兼容行为
      ...(expectedFingerprint
        ? { hostVerifier: (key: Buffer) => hostKeyMatches(key, expectedFingerprint) }
        : {}),
    })
  })

  server = createServer(socket => {
    sockets.add(socket)
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
      if (err) { socket.end(); return }
      socket.pipe(stream).pipe(socket)
      stream.on('error', () => socket.destroy())
      socket.on('error', () => stream.destroy())
      socket.on('close', () => { sockets.delete(socket); stream.destroy() })
    })
  })
  await new Promise<void>((resolve, reject) => {
    const onServerError = (err: Error) => { shutdown(); reject(err) }
    server!.once('error', onServerError)
    server!.listen(0, '127.0.0.1', () => {
      server!.off('error', onServerError)
      server!.on('error', () => shutdown())
      resolve()
    })
  })
  if (closed) throw new Error(t('err.sshTunnelTimeout'))
  const addr = server.address() as { port: number }
  return {
    host: '127.0.0.1',
    port: addr.port,
    async close() {
      shutdown()
      await new Promise<void>(resolve => server?.listening ? server.close(() => resolve()) : resolve())
      try { client.end() } catch { /* already closed */ }
    },
  }
}
