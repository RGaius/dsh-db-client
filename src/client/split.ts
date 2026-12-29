export const EXPLORER_DEFAULT_WIDTH = 290
export const EXPLORER_MIN_WIDTH = 220
export const EXPLORER_MAX_WIDTH = 520
export const WORK_MIN_WIDTH = 360

/** Clamp the left explorer width so both the tree and the work area stay usable. */
export function clampExplorerWidth(next: number, containerWidth: number): number {
  const max = Math.min(EXPLORER_MAX_WIDTH, Math.max(EXPLORER_MIN_WIDTH, containerWidth - WORK_MIN_WIDTH))
  return Math.min(Math.max(Math.round(next), EXPLORER_MIN_WIDTH), max)
}

export const EDITOR_DEFAULT_HEIGHT = 210
export const EDITOR_MIN_HEIGHT = 80
export const RESULT_MIN_HEIGHT = 96
export const TOOLBAR_HEIGHT = 38
export const SPLITTER_HEIGHT = 6
export const RESULT_TABS_HEIGHT = 32
export const STATUS_HEIGHT = 26

/** Clamp the SQL editor height so both the editor and the bottom result panel stay usable. */
export function clampEditorHeight(next: number, mainHeight: number): number {
  const reserved = TOOLBAR_HEIGHT + SPLITTER_HEIGHT + RESULT_TABS_HEIGHT + STATUS_HEIGHT + RESULT_MIN_HEIGHT
  const max = Math.max(EDITOR_MIN_HEIGHT, mainHeight - reserved)
  return Math.min(Math.max(Math.round(next), EDITOR_MIN_HEIGHT), max)
}
