import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, type DshClientContext } from '../../src/client/index.ts'

interface Recorded {
  slot: string
  definition: Record<string, any>
  component: unknown
}

function makeContext(options: { rightTabs?: boolean } = {}) {
  const registrations: Recorded[] = []
  const tabDefinitions: Array<Record<string, any>> = []
  const disposers: Array<() => void> = []
  const tabsService = {
    register(definition: Record<string, any>) {
      tabDefinitions.push(definition)
      return () => {
        const index = tabDefinitions.indexOf(definition)
        if (index >= 0) tabDefinitions.splice(index, 1)
      }
    },
  }
  const rightAvailable = options.rightTabs ?? true
  const ctx = {
    slots: {
      inject(_slot: string, register: () => () => void) {
        const off = register()
        disposers.push(off)
        return () => off()
      },
      register(definition: Record<string, any>, component: unknown) {
        const entry: Recorded = { slot: definition.name, definition, component }
        registrations.push(entry)
        return () => {
          const index = registrations.indexOf(entry)
          if (index >= 0) registrations.splice(index, 1)
        }
      },
    },
    locale: {
      getSnapshot: () => ({ active: 'zh' }),
      register: () => () => {},
      subscribe: () => () => {},
    },
    effect(fn: () => void | (() => void)) {
      const off = fn()
      if (typeof off === 'function') disposers.push(off)
    },
    on: () => () => {},
    get(name: string) {
      return name === 'sidebarRightTabs' && rightAvailable ? tabsService : undefined
    },
    inject(deps: string[], callback: (scope: any) => void | (() => void)) {
      if (deps.includes('sidebarRightTabs')) {
        const off = callback({
          get: (name: string) => name === 'sidebarRightTabs' && rightAvailable ? tabsService : undefined,
        })
        if (typeof off === 'function') disposers.push(off)
      }
      return () => {}
    },
  } as unknown as DshClientContext
  return { ctx, registrations, tabDefinitions, disposers }
}

function mockSettings(initial: 'left' | 'right') {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!init || !init.method || init.method === 'GET') {
      return new Response(JSON.stringify({ entryPosition: initial }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const body = JSON.parse(String(init.body)) as { entryPosition?: string }
    return new Response(JSON.stringify({ entryPosition: body.entryPosition }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('client entry placement', () => {
  it('mounts the left navigation entry and the settings section by default', async () => {
    mockSettings('left')
    const { ctx, registrations, tabDefinitions } = makeContext()
    apply(ctx)
    await flush()

    const slots = registrations.map(item => item.slot)
    expect(slots).toContain('sidebar.panellist')
    expect(slots).toContain('main')
    expect(slots).toContain('settings.section')
    expect(slots).toContain('settings.section.icon')
    // The right tab body stays registered (so an already-open right tab keeps rendering),
    // but the right sidebar guide entry is absent while the entry lives on the left.
    expect(slots).toContain('sidebar.right.pane.tab')
    expect(tabDefinitions).toHaveLength(1)
    expect(tabDefinitions[0].guide).toBeUndefined()

    const nav = registrations.find(item => item.slot === 'sidebar.panellist')!
    expect(nav.definition.id).toBe('dsh-db-client')
    expect(nav.definition.label()).toBe('数据源')
    const section = registrations.find(item => item.slot === 'settings.section')!
    expect(section.definition.id).toBe('dsh-db-client')
    expect(section.definition.label()).toBe('数据源')
  })

  it('switches to the right sidebar tab and guide entry when the saved preference is right', async () => {
    mockSettings('right')
    const { ctx, registrations, tabDefinitions } = makeContext({ rightTabs: true })
    apply(ctx)
    await flush()

    const slots = registrations.map(item => item.slot)
    expect(slots).not.toContain('sidebar.panellist')
    expect(slots).not.toContain('main')
    expect(slots).toContain('sidebar.right.pane.tab')

    const body = registrations.find(item => item.slot === 'sidebar.right.pane.tab')!
    expect(body.definition.key).toBe('dsh-db-client')

    expect(tabDefinitions).toHaveLength(1)
    expect(tabDefinitions[0].id).toBe('dsh-db-client')
    expect(tabDefinitions[0].kind).toBe('dsh-db-client')
    expect(tabDefinitions[0].title()).toBe('数据源')
    expect(tabDefinitions[0].guide?.[0]).toMatchObject({ id: 'db-client', order: 50 })
    expect(tabDefinitions[0].guide?.[0].title()).toBe('数据源')
  })

  it('keeps the left entry when the host has no right sidebar service', async () => {
    mockSettings('right')
    const { ctx, registrations, tabDefinitions } = makeContext({ rightTabs: false })
    apply(ctx)
    await flush()

    const slots = registrations.map(item => item.slot)
    expect(slots).toContain('sidebar.panellist')
    expect(slots).toContain('main')
    expect(slots).not.toContain('sidebar.right.pane.tab')
    expect(tabDefinitions).toHaveLength(0)
  })
})
