import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeEntryPosition, UiSettingsService } from '../../src/host/services/ui-settings.ts'

describe('UiSettingsService', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbc-ui-settings-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('defaults to the left entry and persists a right choice across restarts', () => {
    const first = new UiSettingsService(dir)
    expect(first.get()).toEqual({ entryPosition: 'left' })

    const updated = first.update({ entryPosition: 'right' })
    expect(updated).toEqual({ entryPosition: 'right' })
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({ entryPosition: 'right' })

    const reloaded = new UiSettingsService(dir)
    expect(reloaded.get().entryPosition).toBe('right')
  })

  it('rejects invalid positions without overwriting the stored preference', () => {
    const service = new UiSettingsService(dir)
    service.update({ entryPosition: 'right' })
    expect(() => service.update({ entryPosition: 'top' as never })).toThrow(/left|right/)
    expect(service.get().entryPosition).toBe('right')
  })

  it('falls back to the default when the persisted file is corrupt or unknown', () => {
    writeFileSync(join(dir, 'settings.json'), '{not-json', 'utf8')
    expect(new UiSettingsService(dir).get().entryPosition).toBe('left')

    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ entryPosition: 'sideways' }), 'utf8')
    expect(new UiSettingsService(dir).get().entryPosition).toBe('left')
  })

  it('normalizes only exact left/right literals', () => {
    expect(normalizeEntryPosition('left')).toBe('left')
    expect(normalizeEntryPosition('right')).toBe('right')
    expect(normalizeEntryPosition('Right')).toBeUndefined()
    expect(normalizeEntryPosition(undefined)).toBeUndefined()
  })
})
