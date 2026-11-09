import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Config as CoreConfig } from '@super110/core'
import { Config, apply, inject, name } from '../src/index.ts'
import { fieldsOf } from '../src/client/schema-patch.ts'
import type { PanelRequest, PanelResponse, WebServerRoute } from '../src/contract.ts'
import { FakeService, call, ticket } from './fake-panel.ts'

/** A cordis context reduced to the three things `apply` touches. */
interface FakeCtx {
  readonly routes: WebServerRoute[]
  readonly injected: string[][]
  readonly disposers: (() => unknown)[]
  readonly unmounts: string[]
  /** Services this plugin provided, by name. */
  readonly provided: Record<string, unknown>
  get(name: string): unknown
  provide(name: string, value: unknown): () => void
  inject(deps: string[], callback: (scope: FakeCtx) => void): void
  effect(body: () => () => unknown): void
}

/**
 * Build the context.
 *
 * `inject` mirrors the host: the callback runs only while every dependency is
 * provided, which is what keeps a headless profile from mounting a route.
 */
function fakeCtx(services: Record<string, unknown>, options: { webServer?: boolean } = {}): FakeCtx {
  const ctx: FakeCtx = {
    routes: [],
    injected: [],
    disposers: [],
    unmounts: [],
    provided: {},
    get: (serviceName) => services[serviceName],
    provide(serviceName: string, value: unknown) {
      ctx.provided[serviceName] = value
      return () => {
        delete ctx.provided[serviceName]
      }
    },
    inject(deps, callback) {
      ctx.injected.push([...deps])
      if (deps.every((dep) => services[dep] !== undefined)) callback(ctx)
    },
    effect(body) {
      ctx.disposers.push(body())
    },
  }
  if (options.webServer !== false) {
    services['webServer'] = {
      register(route: WebServerRoute): () => void {
        ctx.routes.push(route)
        return () => {
          const index = ctx.routes.indexOf(route)
          if (index >= 0) ctx.routes.splice(index, 1)
          ctx.unmounts.push(route.path)
        }
      },
    }
  }
  return ctx
}

const CONFIG = { path: '/super110', sseIntervalMs: 2000, endedLimit: 20 }

/** Drive the registered route, as the host web server would. */
async function hit(route: WebServerRoute, init: Parameters<typeof call>[1] = {}) {
  return call((req, res) => Promise.resolve(route.handler(req as PanelRequest, res as PanelResponse)), init)
}

describe('plugin identity', () => {
  it('exposes the name the bundle patch row attaches to, and the one seam it needs', () => {
    expect(name).toBe('super110-panel')
    expect([...inject]).toEqual(['super110'])
  })

  it('ships the defaults the bundle patch seeds', () => {
    const parsed = Config({}) as unknown as Record<string, unknown>
    expect(parsed['path']).toBe('/super110')
    expect(parsed['sseIntervalMs']).toBe(2000)
    expect(parsed['endedLimit']).toBe(20)
  })
})

describe('apply', () => {
  it('mounts one prefix route that answers the panel API', async () => {
    const service = new FakeService().add(ticket({ id: 'tk-1' }))
    const ctx = fakeCtx({ super110: service })
    apply(ctx as unknown as Context, CONFIG)

    expect(ctx.injected).toEqual([['webServer']])
    expect(ctx.routes.length).toBe(1)
    const route = ctx.routes[0]!
    expect(route.kind).toBe('prefix')
    expect(route.path).toBe('/super110')

    const { response, json } = await hit(route, { url: '/super110/api/tickets' })
    expect(response.status).toBe(200)
    expect((json as Record<string, { id: string }[]>).waiting).toEqual([])
    expect((json as Record<string, { id: string }[]>).working?.map((row) => row.id)).toEqual(['tk-1'])
  })

  it('hands the host a slash-free path even when one was configured', () => {
    const ctx = fakeCtx({ super110: new FakeService() })
    apply(ctx as unknown as Context, { ...CONFIG, path: '/ops/' })
    expect(ctx.routes[0]?.path).toBe('/ops')
  })

  it('mounts nothing when the host has no web server, and never throws', () => {
    const ctx = fakeCtx({ super110: new FakeService() }, { webServer: false })
    expect(() => apply(ctx as unknown as Context, CONFIG)).not.toThrow()
    expect(ctx.injected).toEqual([['webServer']])
    expect(ctx.routes).toEqual([])
  })

  it('mounts nothing when the orchestration service is missing', () => {
    const ctx = fakeCtx({})
    apply(ctx as unknown as Context, CONFIG)
    expect(ctx.routes).toEqual([])
    // No panel, no settings page: publishing the slot would outlive the view.
    expect(ctx.provided['super110Settings']).toBeUndefined()
  })

  it('publishes the settings slot and claims this deployment\'s own sections', () => {
    const ctx = fakeCtx({ super110: new FakeService() })
    apply(ctx as unknown as Context, CONFIG)
    const slot = ctx.provided['super110Settings'] as {
      register(section: { id: string; title: string; entries: readonly string[] }): () => void
      list(): readonly {
        id: string
        groups?: readonly { row: string; title: string; fields: readonly string[] }[]
      }[]
    }
    expect(slot.list().map((section) => section.id)).toEqual(['model', 'bot', 'panel'])
    // A plugin that loads later claims its own section through the same slot.
    slot.register({ id: 'image-gen', title: '图片生成', order: 30, entries: ['super110-image-gen'] })
    expect(slot.list().map((section) => section.id)).toEqual(['model', 'bot', 'panel', 'image-gen'])
  })

  it('groups exactly the fields the core row has, so a rename cannot empty a block', () => {
    const ctx = fakeCtx({ super110: new FakeService() })
    apply(ctx as unknown as Context, CONFIG)
    const slot = ctx.provided['super110Settings'] as {
      list(): readonly { id: string; groups?: readonly { row: string; fields: readonly string[] }[] }[]
    }
    const bot = slot.list().find((section) => section.id === 'bot')
    const claimed = (bot?.groups ?? [])
      .filter((group) => group.row === 'super110-core')
      .flatMap((group) => group.fields)
    const present = fieldsOf(CoreConfig).map((field) => field.path)
    // The grouping table is written by hand next to the claim, so the failure
    // that matters is drift: a field renamed in the schema would otherwise fall
    // silently into the trailing block, and a block could name a field that no
    // longer exists.
    expect(claimed.filter((field) => !present.includes(field))).toEqual([])
    expect(present.filter((field) => !claimed.includes(field))).toEqual([])
  })

  it('unmounts the route and drops open streams when the plugin unloads', async () => {
    const ctx = fakeCtx({ super110: new FakeService() })
    apply(ctx as unknown as Context, CONFIG)
    const route = ctx.routes[0]!

    const opened = await hit(route, { url: '/super110/api/events' })
    expect(opened.response.chunks.length).toBe(1)
    expect(ctx.disposers.length).toBe(1)

    ctx.disposers[0]?.()
    expect(ctx.unmounts).toEqual(['/super110'])
    expect(ctx.routes).toEqual([])
    // The stream the page held is closed with the route: nothing keeps ticking.
    expect(opened.response.chunks.length).toBe(1)
  })
})
