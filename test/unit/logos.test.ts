import { describe, expect, it } from 'vitest'
import { DRIVER_LOGOS, driverLogo } from '../../src/web/logos.ts'

describe('driver brand logos', () => {
  it('provides inline SVG logos for built-in drivers', () => {
    for (const [type, color] of [
      ['mysql', '#4479A1'], ['postgresql', '#4169E1'], ['redis', '#FF4438'],
      ['oceanbase', '#0181FD'], ['oracle', '#F80000'], ['sqlserver', '#CC2927'],
    ]) {
      const svg = driverLogo(type)
      expect(svg).toContain('<svg class="dbc-logo"')
      expect(svg).toContain(`fill="${color}"`)
      expect(svg).toContain('<path d="')
      expect(DRIVER_LOGOS[type].paths.length).toBeGreaterThan(0)
    }
  })

  it('handles case-insensitive type and custom class names', () => {
    expect(driverLogo('PostgreSQL', 'dbc-logo sm')).toContain('class="dbc-logo sm"')
    expect(driverLogo('MySQL')).toContain('aria-label="MySQL"')
  })

  it('returns empty string for unknown or SPI drivers so UI falls back to text badge', () => {
    expect(driverLogo('clickhouse')).toBe('')
    expect(driverLogo('')).toBe('')
  })
})
