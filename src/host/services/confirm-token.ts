import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export interface ConfirmTokenPayload {
  connectionId: string
  consoleId: string
  hash: string
  exp: number
  nonce: string
}

export interface ConfirmBinding {
  connectionId: string
  consoleId: string
  hash: string
}

/**
 * One-time, SQL-bound HMAC token for high-risk execution confirmation.
 * Issued on the 409 response and consumed on the follow-up /exec request.
 * The process-local signing key is never persisted; restarting DSH invalidates
 * outstanding tokens automatically.
 */
export class ConfirmTokenService {
  private readonly key: Buffer
  private readonly consumed = new Map<string, number>()

  constructor(key?: Buffer) {
    this.key = key ?? randomBytes(32)
  }

  static sqlHash(sql: string, connectionId: string, consoleId: string): string {
    return createHash('sha256')
      .update(`${connectionId}\0${consoleId}\0${sql}`)
      .digest('hex')
  }

  issue(binding: ConfirmBinding, ttlMs = 60_000): string {
    const payload: ConfirmTokenPayload = {
      ...binding,
      exp: Date.now() + ttlMs,
      nonce: randomBytes(12).toString('hex'),
    }
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const sig = createHmac('sha256', this.key).update(body).digest('base64url')
    return `${body}.${sig}`
  }

  consume(token: string | undefined, expected: ConfirmBinding): boolean {
    if (!token) return false
    const parts = token.split('.')
    if (parts.length !== 2) return false
    const [body, sig] = parts
    const expectedSig = createHmac('sha256', this.key).update(body).digest()
    let actualSig: Buffer
    try { actualSig = Buffer.from(sig, 'base64url') } catch { return false }
    if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) return false

    let payload: ConfirmTokenPayload
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ConfirmTokenPayload
    } catch { return false }
    if (payload.exp <= Date.now()) return false
    if (payload.connectionId !== expected.connectionId
      || payload.consoleId !== expected.consoleId
      || payload.hash !== expected.hash) return false

    const digest = createHash('sha256').update(token).digest('hex')
    if (this.consumed.has(digest)) return false
    this.prune()
    this.consumed.set(digest, payload.exp)
    return true
  }

  private prune(): void {
    const now = Date.now()
    for (const [digest, exp] of this.consumed) {
      if (exp <= now) this.consumed.delete(digest)
    }
  }
}
