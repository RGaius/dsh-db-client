import { describe, expect, it } from 'vitest'
import {
  clampEditorHeight,
  clampExplorerWidth,
  EDITOR_DEFAULT_HEIGHT,
  EXPLORER_DEFAULT_WIDTH,
  EXPLORER_MIN_WIDTH,
  EXPLORER_MAX_WIDTH,
  WORK_MIN_WIDTH,
  EDITOR_MIN_HEIGHT,
  RESULT_MIN_HEIGHT,
  TOOLBAR_HEIGHT,
  SPLITTER_HEIGHT,
  RESULT_TABS_HEIGHT,
  STATUS_HEIGHT,
} from '../../src/client/split.ts'

describe('clampEditorHeight', () => {
  const reserved = TOOLBAR_HEIGHT + SPLITTER_HEIGHT + RESULT_TABS_HEIGHT + STATUS_HEIGHT + RESULT_MIN_HEIGHT

  it('keeps the default height when the panel is tall enough', () => {
    expect(clampEditorHeight(EDITOR_DEFAULT_HEIGHT, 800)).toBe(EDITOR_DEFAULT_HEIGHT)
  })

  it('rounds and preserves heights within bounds', () => {
    expect(clampEditorHeight(305.6, 800)).toBe(306)
  })

  it('never shrinks the editor below the minimum', () => {
    expect(clampEditorHeight(-40, 800)).toBe(EDITOR_MIN_HEIGHT)
    expect(clampEditorHeight(10, 300)).toBe(EDITOR_MIN_HEIGHT)
  })

  it('leaves enough room for the bottom result panel', () => {
    const mainHeight = 520
    expect(clampEditorHeight(9999, mainHeight)).toBe(mainHeight - reserved)
  })

  it('guarantees a usable editor even in a very short container', () => {
    expect(clampEditorHeight(400, 120)).toBe(EDITOR_MIN_HEIGHT)
  })
})

describe('clampExplorerWidth', () => {
  it('keeps the default width when the container is wide enough', () => {
    expect(clampExplorerWidth(EXPLORER_DEFAULT_WIDTH, 1200)).toBe(EXPLORER_DEFAULT_WIDTH)
  })

  it('never shrinks below the minimum or exceeds the maximum', () => {
    expect(clampExplorerWidth(50, 1200)).toBe(EXPLORER_MIN_WIDTH)
    expect(clampExplorerWidth(9999, 1200)).toBe(EXPLORER_MAX_WIDTH)
  })

  it('leaves enough room for the work area when the container is narrow', () => {
    expect(clampExplorerWidth(9999, 800)).toBe(800 - WORK_MIN_WIDTH)
    expect(clampExplorerWidth(400, 500)).toBe(EXPLORER_MIN_WIDTH)
  })
})
