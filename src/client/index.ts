import React from 'react'
import { LOCALE_MESSAGE, LOCALE_NS, LOCALE_READY_MESSAGE, hostDictionaries } from './i18n.ts'
import { normalizeLocale, translate } from '../shared/i18n.ts'
import type { EntryPosition } from '../shared/types.ts'

export const name = 'dsh-db-client/client'
export const inject = ['slots', 'theme', 'locale']

interface ThemeSnapshotLike {
  preference: string
  active: { colorScheme: 'light' | 'dark'; tokens: Record<string, string> }
  fontSizes?: Record<string, number>
  fontFamilies?: Record<string, string>
}

interface SidebarRightGuideEntryLike {
  id: string
  order: number
  title: () => string
  description?: () => string
  icon?: React.ComponentType<{ size?: number; className?: string }>
}

interface SidebarRightTabDefinitionLike {
  id: string
  kind: string
  title: (address: string) => string
  guide?: SidebarRightGuideEntryLike[]
}

interface SidebarRightTabsLike {
  register(definition: SidebarRightTabDefinitionLike): () => void
}

export interface DshClientContext {
  slots: {
    inject(slot: string, register: () => () => void): () => void
    register(definition: {
      name: string
      key?: string
      id?: string
      order?: number
      label?: string | (() => string)
    }, component: React.ComponentType<any>): () => void
  }
  theme?: { getTheme(): ThemeSnapshotLike }
  locale?: {
    getSnapshot(): { active: string }
    register(ns: string, locale: string, dict: Record<string, string>): () => void
    subscribe(fn: () => void): () => void
  }
  effect?(fn: () => void | (() => void), label?: string): void
  on(event: string, listener: () => void): (() => void) | void
  /** Optional Cordis service lookup (present on real client contexts, absent in minimal test doubles). */
  get?(name: string): unknown
  /** Optional Cordis dependency injection; runs the callback once the named services exist. */
  inject?(deps: string[], callback: (scope: DshClientContext) => void | (() => void)): () => void
}

/** Shared between the left sidebar launcher / right sidebar tab and the central main panel. */
const PANEL_ID = 'dsh-db-client'
const SETTINGS_SECTION_ID = 'dsh-db-client'
const SETTINGS_SECTION_ORDER = 45
const RIGHT_ENTRY_ID = 'dsh-db-client'
const RIGHT_ENTRY_KIND = 'dsh-db-client'
const SETTINGS_API = '/api/dsh-db-client/settings'
const UI_BASE = '/api/dsh-db-client/ui/'
const THEME_MESSAGE = 'dsh-db-client:theme'
const THEME_READY_MESSAGE = 'dsh-db-client:theme-ready'

/** Placement control face injected into the plugin's settings section. */
export interface PlacementController {
  getPosition(): EntryPosition
  isRightAvailable(): boolean
  subscribe(listener: () => void): () => void
  setPosition(next: EntryPosition): Promise<void>
}

function activeLocale(ctx: DshClientContext) {
  return normalizeLocale(ctx.locale?.getSnapshot().active)
}

function t(ctx: DshClientContext, key: string, params?: Record<string, string | number>): string {
  return translate(activeLocale(ctx), key, params)
}

function themePayload(ctx: DshClientContext): Record<string, unknown> | undefined {
  const snapshot = ctx.theme?.getTheme()
  if (!snapshot) return undefined
  return {
    colorScheme: snapshot.active.colorScheme,
    preference: snapshot.preference,
    tokens: snapshot.active.tokens ?? {},
    fontSizes: snapshot.fontSizes ?? {},
    fontFamilies: snapshot.fontFamilies ?? {},
  }
}

function serviceOf<T>(ctx: DshClientContext, name: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') return ctx.get(name) as T | undefined
  } catch { /* optional service */ }
  return undefined
}

/** The database client SPA is served by the Host half; embedding it keeps one implementation for both modes. */
function DbClientBody({ ctx }: { ctx: DshClientContext }): React.ReactElement {
  const ref = React.useRef<HTMLIFrameElement | null>(null)
  const sendTheme = React.useCallback(() => {
    const payload = themePayload(ctx)
    const win = ref.current?.contentWindow
    if (win && payload) win.postMessage({ type: THEME_MESSAGE, payload }, window.location.origin)
  }, [ctx])
  const sendLocale = React.useCallback(() => {
    const frame = ref.current
    if (!frame) return
    frame.title = t(ctx, 'app.title')
    const win = frame.contentWindow
    if (win) win.postMessage({ type: LOCALE_MESSAGE, payload: { locale: activeLocale(ctx) } }, window.location.origin)
  }, [ctx])
  const sendAll = React.useCallback(() => { sendTheme(); sendLocale() }, [sendTheme, sendLocale])

  React.useEffect(() => {
    const onReady = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      if (event.source !== ref.current?.contentWindow) return
      if (event.data?.type === THEME_READY_MESSAGE || event.data?.type === LOCALE_READY_MESSAGE) sendAll()
    }
    window.addEventListener('message', onReady)
    const disposeTheme = ctx.on('theme/change', sendTheme)
    const disposeLocale = ctx.locale?.subscribe(sendLocale)
    sendAll()
    return () => {
      window.removeEventListener('message', onReady)
      if (typeof disposeTheme === 'function') disposeTheme()
      if (typeof disposeLocale === 'function') disposeLocale()
    }
  }, [ctx, sendAll, sendTheme, sendLocale])

  return React.createElement('iframe', {
    ref,
    src: `${UI_BASE}?locale=${activeLocale(ctx)}`,
    title: t(ctx, 'app.title'),
    onLoad: sendAll,
    style: {
      width: '100%',
      height: '100%',
      border: 'none',
      display: 'block',
      background: 'transparent',
    },
  })
}

/** Decorative database glyph for the navigation rail / sidebar rows / settings icons. */
function DbClientIcon({ size = 16, className }: { size?: number; className?: string }): React.ReactElement {
  return React.createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className,
    'aria-hidden': true,
  },
    React.createElement('ellipse', { cx: 12, cy: 5.5, rx: 7.5, ry: 3 }),
    React.createElement('path', { d: 'M4.5 5.5v13c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-13' }),
    React.createElement('path', { d: 'M4.5 12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3' }),
  )
}

/**
 * Settings section rendered in DSH Settings (and on the plugin's page in the Plugins view):
 * switches the plugin entry between the left navigation rail and the right sidebar.
 */
function DbClientSettingsSection({ ctx, placement }: { ctx: DshClientContext; placement: PlacementController }): React.ReactElement {
  const position = React.useSyncExternalStore(placement.subscribe, placement.getPosition, placement.getPosition)
  const rightAvailable = React.useSyncExternalStore(placement.subscribe, placement.isRightAvailable, placement.isRightAvailable)
  const [, refreshLocale] = React.useState(0)
  React.useEffect(() => {
    const off = ctx.locale?.subscribe(() => refreshLocale(n => n + 1))
    return () => { if (typeof off === 'function') off() }
  }, [ctx])
  const [saving, setSaving] = React.useState<EntryPosition | null>(null)
  const [saved, setSaved] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const choose = (next: EntryPosition): void => {
    if (saving !== null || next === position) return
    if (next === 'right' && !rightAvailable) return
    setSaving(next)
    setSaved(false)
    setError(null)
    void placement.setPosition(next).then(() => {
      setSaved(true)
    }).catch((reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(t(ctx, 'settings.saveFailed', { error: message }))
    }).finally(() => {
      setSaving(null)
    })
  }

  const option = (value: EntryPosition, titleKey: string, descKey: string, disabled: boolean): React.ReactElement => {
    const active = position === value
    return React.createElement('label', {
      key: value,
      style: {
        display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px', borderRadius: 8,
        border: `1px solid ${active ? 'currentColor' : 'rgba(128,128,128,.32)'}`,
        background: active ? 'rgba(128,128,128,.08)' : 'transparent',
        opacity: disabled ? 0.45 : 1,
        cursor: disabled || saving !== null ? 'default' : 'pointer',
      },
    },
      React.createElement('input', {
        type: 'radio',
        name: 'dbc-entry-position',
        checked: active,
        disabled: disabled || saving !== null,
        onChange: () => choose(value),
        style: { marginTop: 2, accentColor: 'currentColor' },
      }),
      React.createElement('span', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        React.createElement('span', { style: { fontWeight: 500 } }, t(ctx, titleKey)),
        React.createElement('span', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.5 } }, t(ctx, descKey)),
      ),
    )
  }

  return React.createElement('div', {
    'data-dbc-settings': 'placement',
    style: { display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0', maxWidth: 560, fontSize: 13 },
  },
    React.createElement('div', { style: { fontWeight: 600, fontSize: 14 } }, t(ctx, 'settings.entryPosition')),
    React.createElement('div', { style: { opacity: 0.7, lineHeight: 1.55 } }, t(ctx, 'settings.entryPositionDesc')),
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      option('left', 'settings.placement.left', 'settings.placement.leftDesc', false),
      option('right', 'settings.placement.right', 'settings.placement.rightDesc', !rightAvailable),
    ),
    ...(rightAvailable ? [] : [React.createElement('div', { key: 'unavailable', style: { opacity: 0.65, fontSize: 12 } }, t(ctx, 'settings.rightUnavailable'))]),
    ...(error ? [React.createElement('div', { key: 'error', role: 'alert', style: { color: '#e5484d', fontSize: 12 } }, error)] : []),
    ...(saved ? [React.createElement('div', { key: 'saved', role: 'status', style: { opacity: 0.75, fontSize: 12 } }, t(ctx, 'settings.saved'))] : []),
  )
}

export function apply(ctx: DshClientContext): void {
  // Register zh/en dictionaries into the host locale service and react to live switches.
  if (ctx.locale) {
    const registerDicts = () => {
      const dicts = hostDictionaries()
      const offs = [
        ctx.locale!.register(LOCALE_NS, 'zh', dicts.zh),
        ctx.locale!.register(LOCALE_NS, 'en', dicts.en),
      ]
      return () => offs.forEach(off => off())
    }
    if (ctx.effect) ctx.effect(registerDicts, 'dsh-db-client: dictionaries')
    else registerDicts()
  }

  // ---- Entry placement (left navigation rail vs right sidebar), persisted by the Host ----
  // The right sidebar tab type/body stay registered whenever the right sidebar exists so tabs
  // opened while in right mode (or restored from a saved layout) keep rendering; only the guide
  // entry — the visible "entry" in the right sidebar — follows the preference.
  let disposed = false
  let savedPosition: EntryPosition = 'left'
  let leftMounted = false
  let leftDisposers: Array<() => void> = []
  let rightTabs: SidebarRightTabsLike | undefined
  let rightRegistration: { disposeType: () => void; disposeBody: () => void; hasGuide: boolean } | null = null
  let savedByUser = false
  const listeners = new Set<() => void>()

  const emit = (): void => {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* a broken subscriber must not break placement */ }
    }
  }

  const runDisposers = (pending: Array<() => void>): void => {
    for (const off of pending) {
      try { off() } catch { /* already disposed */ }
    }
  }

  const mountLeft = (): void => {
    const offs: Array<() => void> = []
    offs.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 5,
      label: () => t(ctx, 'app.title'),
    }, DbClientIcon)))
    offs.push(ctx.slots.inject('main', () =>
      ctx.slots.register({ name: 'main', key: PANEL_ID }, () => DbClientBody({ ctx }))))
    leftDisposers = offs
    leftMounted = true
  }

  const unmountLeft = (): void => {
    const pending = leftDisposers
    leftDisposers = []
    leftMounted = false
    runDisposers(pending)
  }

  const disposeRight = (): void => {
    const current = rightRegistration
    rightRegistration = null
    if (!current) return
    runDisposers([current.disposeBody, current.disposeType])
  }

  const mountRight = (withGuide: boolean): boolean => {
    const tabs = rightTabs
    if (!tabs) return false
    try {
      const disposeType = tabs.register({
        id: RIGHT_ENTRY_ID,
        kind: RIGHT_ENTRY_KIND,
        title: () => t(ctx, 'app.title'),
        ...(withGuide
          ? {
              guide: [{
                id: 'db-client',
                order: 50,
                title: () => t(ctx, 'app.title'),
                description: () => t(ctx, 'settings.rightGuideDesc'),
                icon: DbClientIcon,
              }],
            }
          : {}),
      })
      const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: RIGHT_ENTRY_ID,
      }, () => DbClientBody({ ctx })))
      rightRegistration = { disposeType, disposeBody, hasGuide: withGuide }
      return true
    } catch (error) {
      console.error('[dsh-db-client] failed to register right sidebar entry', error)
      return false
    }
  }

  const reconcile = (): void => {
    if (disposed) return
    const useRight = savedPosition === 'right' && rightTabs !== undefined
    if (useRight) {
      if (leftMounted) unmountLeft()
    } else if (!leftMounted) {
      mountLeft()
    }
    if (rightTabs) {
      const wantGuide = savedPosition === 'right'
      if (!rightRegistration) {
        mountRight(wantGuide)
      } else if (rightRegistration.hasGuide !== wantGuide) {
        disposeRight()
        mountRight(wantGuide)
      }
    } else {
      disposeRight()
    }
    emit()
  }

  // Left entry is mounted immediately (default); a saved "right" preference switches once loaded.
  reconcile()

  const attachRightTabs = (tabs: SidebarRightTabsLike | undefined): void => {
    if (!tabs || typeof tabs.register !== 'function') return
    if (rightTabs === tabs) return
    rightTabs = tabs
    reconcile()
    emit()
  }

  let offSeat: (() => void) | undefined
  if (typeof ctx.inject === 'function') {
    try {
      offSeat = ctx.inject(['sidebarRightTabs'], (injected) => {
        const tabs = (typeof injected.get === 'function'
          ? injected.get('sidebarRightTabs')
          : (injected as unknown as { sidebarRightTabs?: unknown }).sidebarRightTabs) as SidebarRightTabsLike | undefined
        attachRightTabs(tabs)
        return () => {
          rightTabs = undefined
          disposeRight()
          reconcile()
        }
      })
    } catch { /* optional service */ }
  }
  attachRightTabs(serviceOf<SidebarRightTabsLike>(ctx, 'sidebarRightTabs'))

  async function setPosition(next: EntryPosition): Promise<void> {
    if (next === 'right' && !rightTabs) throw new Error(t(ctx, 'settings.rightUnavailable'))
    const res = await fetch(SETTINGS_API, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Locale': activeLocale(ctx) },
      body: JSON.stringify({ entryPosition: next }),
    })
    let data: { entryPosition?: unknown; error?: string } = {}
    try { data = await res.json() as { entryPosition?: unknown; error?: string } } catch { /* non-JSON error body */ }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    savedByUser = true
    savedPosition = data.entryPosition === 'right' ? 'right' : 'left'
    reconcile()
    emit()
  }

  const placement: PlacementController = {
    getPosition: () => savedPosition,
    isRightAvailable: () => rightTabs !== undefined,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setPosition,
  }

  // Load the persisted preference from the Host; failures keep the left default.
  void (async () => {
    try {
      const res = await fetch(SETTINGS_API, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      if (!res.ok) return
      const data = await res.json() as { entryPosition?: unknown }
      if (disposed || savedByUser) return
      if (data.entryPosition === 'right' || data.entryPosition === 'left') {
        savedPosition = data.entryPosition
        reconcile()
        emit()
      }
    } catch { /* standalone or offline: keep left default */ }
  })()

  // Settings section (Settings → Data Sources / Plugins page) with the placement switch.
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SETTINGS_SECTION_ID,
    order: SETTINGS_SECTION_ORDER,
    label: () => t(ctx, 'settings.title'),
  }, () => DbClientSettingsSection({ ctx, placement })))

  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: SETTINGS_SECTION_ID,
  }, (props: { size?: number }) => DbClientIcon({ size: props?.size ?? 16 })))

  const cleanup = (): void => {
    disposed = true
    unmountLeft()
    disposeRight()
    try { offSeat?.() } catch { /* ignore */ }
    listeners.clear()
  }
  if (ctx.effect) ctx.effect(() => cleanup, 'dsh-db-client: entry placement')
  else if (typeof window !== 'undefined') window.addEventListener('beforeunload', cleanup, { once: true })
}
