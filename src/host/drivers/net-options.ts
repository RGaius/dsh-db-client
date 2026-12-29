import { readFileSync } from 'node:fs'
import type { DataSourceConfig } from '../../shared/types.ts'
import type { DriverContext } from './types.ts'
import { createSshTunnel, type SshTunnel } from '../services/ssh-tunnel.ts'

export interface TlsConnectionOptions {
  rejectUnauthorized: boolean
  ca?: Buffer
  cert?: Buffer
  key?: Buffer
}

/** TLS options with certificate verification enabled by default. */
export function buildTlsOptions(
  opts: Record<string, unknown>,
  enabled: boolean,
  keyPrefix = 'ssl',
): TlsConnectionOptions | undefined {
  if (!enabled) return undefined
  const read = (suffix: string): Buffer | undefined => {
    const p = opts[`${keyPrefix}${suffix}`]
    if (typeof p !== 'string' || !p.trim()) return undefined
    return readFileSync(p.trim())
  }
  return {
    rejectUnauthorized: opts.tlsRejectUnauthorized !== false,
    ca: read('CaFile'),
    cert: read('CertFile'),
    key: read('KeyFile'),
  }
}

export interface ResolvedEndpoint {
  host: string
  port: number
  close(): Promise<void>
}

/** Resolves the effective TCP endpoint, opening an SSH tunnel when configured. */
export async function resolveEndpoint(
  config: DataSourceConfig,
  context: DriverContext | undefined,
  connectTimeout = 10000,
): Promise<ResolvedEndpoint> {
  const opts = config.options ?? {}
  if (!opts.sshTunnel) {
    return { host: config.host, port: config.port, close: async () => {} }
  }
  const ref = typeof opts.sshPasswordRef === 'string' ? opts.sshPasswordRef : undefined
  const sshPassword = ref
    ? context?.resolveRef?.(ref)
    : typeof opts.sshPassword === 'string' ? opts.sshPassword : undefined
  const passphraseRef = typeof opts.sshPassphraseRef === 'string' ? opts.sshPassphraseRef : undefined
  const passphrase = passphraseRef
    ? context?.resolveRef?.(passphraseRef)
    : typeof opts.sshPassphrase === 'string' ? opts.sshPassphrase : undefined
  const tunnel: SshTunnel = await createSshTunnel({
    host: String(opts.sshHost ?? ''),
    port: Number(opts.sshPort ?? 22),
    username: opts.sshUsername ? String(opts.sshUsername) : undefined,
    password: sshPassword,
    privateKeyPath: opts.sshPrivateKeyPath ? String(opts.sshPrivateKeyPath) : undefined,
    passphrase: passphrase || undefined,
    connectTimeout,
    hostKeyFingerprint: typeof opts.sshHostKeyFingerprint === 'string' && opts.sshHostKeyFingerprint.trim()
      ? opts.sshHostKeyFingerprint.trim()
      : undefined,
  }, config.host, config.port)
  return tunnel
}
