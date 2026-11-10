import { describe, expect, it } from 'vitest'
import type {
  ConfigEditorService,
  ConfigRowEntry,
  ConfigRowState,
  LlmModelInfo,
  LlmProviderInfo,
  LlmService,
} from '../src/contract.ts'
import { createPanel, type Panel } from '../src/routes.ts'
import {
  SECRET_MASK,
  buildSections,
  createSectionRegistry,
  describeModels,
  plainConfig,
  readRow,
  revisionOf,
  stripMasked,
  type SectionRegistry,
} from '../src/settings.ts'
import { FakeService, call } from './fake-panel.ts'

const BASE = '/super110'

/** A Schemastery-shaped node, as far as the masker reads one. */
const ITEM_SCHEMA = {
  type: 'object',
  meta: { default: {} },
  dict: {
    token: { type: 'string', meta: { role: 'secret', default: '' } },
    listenGroups: { type: 'array', inner: { type: 'string' } },
    maxWorkers: { type: 'natural', meta: { default: 3 } },
  },
}

/** One row of the fake profile document. */
interface FakeRow {
  id: string
  name: string
  inherited: Record<string, unknown>
  override: Record<string, unknown>
  /** Absent means the row declares no Config and has no form. */
  schema: unknown
}

/**
 * The config a row is actually running on: the package layer under the
 * profile's override.
 *
 * The host resolves this through the row's schema and hands it to `edit` as
 * `current`. A fake that passed the bare override instead would agree with any
 * code that read the override too — which is how the revision bug below stayed
 * green while every real save was answered 409.
 */
function effective(row: FakeRow): Record<string, unknown> {
  return structuredClone({ ...row.inherited, ...row.override })
}

/** A config editor over an in-memory profile document. */
class FakeEditor implements ConfigEditorService {
  readonly documentPath = '/profiles/dev/cordis.patch.yml'
  readonly rows: FakeRow[] = []
  /** Every config an updater produced, persisted or not. */
  readonly written: Record<string, unknown>[] = []
  /** Rows whose write actually landed. */
  readonly applied: string[] = []

  add(
    id: string,
    options: {
      name?: string
      inherited?: Record<string, unknown>
      override?: Record<string, unknown>
      schema?: unknown
    } = {},
  ): this {
    this.rows.push({
      id,
      name: options.name ?? '@super110/' + id,
      inherited: options.inherited ?? {},
      override: options.override ?? {},
      schema: 'schema' in options ? options.schema : ITEM_SCHEMA,
    })
    return this
  }

  configuration(): readonly ConfigRowState[] {
    return this.rows.map((row) => ({
      entry: {
        options: { id: row.id, name: row.name, config: effective(row) },
        fiber: row.schema === undefined ? undefined : { runtime: { Config: row.schema } },
      },
      inherited: structuredClone(row.inherited),
      override: structuredClone(row.override),
    }))
  }

  async edit(
    entry: ConfigRowEntry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const row = this.rows.find((candidate) => candidate.id === entry.options.id)
    if (row === undefined) throw new Error('Configuration entry is no longer available')
    // Exactly the host's order: derive first (a throw aborts before any write),
    // then persist.
    const next = change(effective(row), structuredClone(row.inherited))
    this.written.push(next)
    row.override = structuredClone(next)
    this.applied.push(row.id)
  }
}

/** A model catalog with one route that refuses to enumerate. */
class FakeLlm implements LlmService {
  readonly providers: LlmProviderInfo[] = [
    { id: 'gateway', name: '网关' },
    { id: 'broken', name: '坏的路由' },
  ]

  listProviders(): readonly LlmProviderInfo[] {
    return this.providers
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider === 'broken') throw new Error('402 no credit')
    return [
      {
        id: 'GLM5.2N',
        name: 'GLM 5.2',
        reasoning: { efforts: [{ id: 'high', name: '高' }], defaultEffort: 'high' },
      },
      { id: 'plain', name: 'Plain' },
    ]
  }
}

function panelOf(options: {
  configEditor?: FakeEditor | undefined
  llm?: FakeLlm | undefined
  registry?: SectionRegistry | undefined
} = {}): Panel {
  return createPanel({
    service: new FakeService(),
    base: BASE,
    endedLimit: 20,
    sseIntervalMs: 2000,
    configEditor: options.configEditor,
    llm: options.llm,
    registry: options.registry,
  })
}

/** Every route hit goes through the real handler. */
function hit(panel: Panel, init: Parameters<typeof call>[1] = {}) {
  return call((req, res) => panel.handler(req, res), init)
}

describe('plainConfig', () => {
  it('merges objects and replaces arrays and scalars wholesale', () => {
    expect(
      plainConfig(
        { maxWorkers: 3, listenGroups: ['a', 'b'], limits: { turns: 30, wall: 3600 } },
        { listenGroups: ['c'], limits: { turns: 10 } },
      ),
    ).toEqual({ maxWorkers: 3, listenGroups: ['c'], limits: { turns: 10, wall: 3600 } })
  })

  it('answers the inherited layer when the profile says nothing', () => {
    expect(plainConfig({ a: 1 }, {})).toEqual({ a: 1 })
  })
})

describe('revisionOf', () => {
  it('fingerprints a raw config deterministically, so a stale form can be noticed', () => {
    expect(revisionOf({})).toBe('bf21a9e8fbc5')
    expect(revisionOf({ a: 1 })).toBe('9f89c740ceb4')
    expect(revisionOf(undefined)).toBe(revisionOf({}))
  })
})

describe('stripMasked', () => {
  it('drops a mask that came back unchanged and keeps everything else', () => {
    const patch = { token: SECRET_MASK, maxWorkers: 8 }
    expect(stripMasked(patch, [['token']])).toEqual({ maxWorkers: 8 })
  })

  it('keeps a secret a person actually retyped', () => {
    expect(stripMasked({ token: 'sk-new' }, [['token']])).toEqual({ token: 'sk-new' })
  })
})

describe('section registry', () => {
  it('orders sections by declared order, and keeps registration order for ties', () => {
    const registry = createSectionRegistry()
    registry.register({ id: 'last', title: '末', order: 5, entries: [] })
    registry.register({ id: 'first', title: '首', order: 1, entries: [] })
    registry.register({ id: 'middle', title: '中', order: 1, entries: [] })
    expect(registry.list().map((section) => section.id)).toEqual(['first', 'middle', 'last'])
  })

  it('refuses a second claim on one id instead of silently dropping a config row', () => {
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', entries: [] })
    expect(() => registry.register({ id: 'bot', title: '再来一次', entries: [] })).toThrow(/already registered/)
  })

  it('withdraws a section when its claimer unloads, id included', () => {
    const registry = createSectionRegistry()
    const dispose = registry.register({ id: 'bot', title: '机器人', entries: [] })
    expect(registry.list().length).toBe(1)
    dispose()
    expect(registry.list()).toEqual([])
    expect(() => registry.register({ id: 'bot', title: '机器人', entries: [] })).not.toThrow()
  })
})

describe('readRow', () => {
  it('shows the value in effect: the inherited layer with the profile override merged in', () => {
    const editor = new FakeEditor().add('super110-core', {
      inherited: { maxWorkers: 3, listenGroups: ['1001'] },
      override: { listenGroups: ['2002'] },
    })
    const row = readRow(editor.configuration()[0]!)
    expect(row?.value).toEqual({ maxWorkers: 3, listenGroups: ['2002'] })
    // raw is the override alone: that is what the document holds.
    expect(row?.raw).toEqual({ listenGroups: ['2002'] })
    // The revision tracks the value in effect, which is what `edit` compares
    // against — not the override the document happens to spell out.
    expect(row?.revision).toBe(revisionOf({ maxWorkers: 3, listenGroups: ['2002'] }))
    expect(row?.title).toBe('@super110/super110-core')
  })

  it('skips a row that declares no Config, because it has no form to render', () => {
    const editor = new FakeEditor()
      .add('super110-core', { schema: undefined })
      .add('super110-panel', { inherited: { path: '/super110' } })
    const rows = editor.configuration().map((state) => readRow(state))
    expect(rows[0]).toBeUndefined()
    expect(rows[1]?.ns).toBe('super110-panel')
  })

  it('sends the schema in the JSON form the wire carries', () => {
    const editor = new FakeEditor().add('super110-core', {
      schema: { toJSON: () => ({ uid: 7, refs: {}, type: 'object' }) },
    })
    expect(readRow(editor.configuration()[0]!)?.schema).toEqual({ uid: 7, refs: {}, type: 'object' })
  })
})

describe('buildSections', () => {
  it('attaches each row to the section that claims it, in the order the section lists', () => {
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', order: 1, entries: ['super110-core', 'super110-onebot'] })
    registry.register({ id: 'tools', title: '工具', order: 2, entries: ['super110-md2img'] })
    const editor = new FakeEditor()
      .add('super110-core', { override: { maxWorkers: 3 } })
      .add('super110-onebot', { override: { selfId: '10001' } })
      .add('super110-md2img', { override: { width: 720 } })
    const rows = editor.configuration().flatMap((state) => {
      const row = readRow(state)
      return row === undefined ? [] : [row]
    })

    const sections = buildSections(rows, registry)
    expect(sections.map((section) => [section.id, section.title, section.order])).toEqual([
      ['bot', '机器人', 1],
      ['tools', '工具', 2],
    ])
    expect(sections[0]?.entries.map((entry) => entry.ns)).toEqual(['super110-core', 'super110-onebot'])
    expect(sections[0]?.entries[0]?.value).toEqual({ maxWorkers: 3 })
  })

  it('drops a claimed row that no longer exists, and a section left with nothing', () => {
    const registry = createSectionRegistry()
    registry.register({ id: 'gone', title: '已卸载', order: 1, entries: ['super110-removed'] })
    registry.register({ id: 'bot', title: '机器人', order: 2, entries: ['super110-core', 'super110-gone-too'] })
    const editor = new FakeEditor().add('super110-core')
    const rows = editor.configuration().flatMap((state) => {
      const row = readRow(state)
      return row === undefined ? [] : [row]
    })
    const sections = buildSections(rows, registry)
    expect(sections.map((section) => section.id)).toEqual(['bot'])
    expect(sections[0]?.entries.map((entry) => entry.ns)).toEqual(['super110-core'])
  })

  it('hides a row nobody claimed, so a hundred plugin rows cannot bury the five that matter', () => {
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', order: 99, entries: ['super110-core'] })
    const editor = new FakeEditor().add('super110-core').add('someone-else', { name: '别人的插件' })
    const rows = editor.configuration().flatMap((state) => {
      const row = readRow(state)
      return row === undefined ? [] : [row]
    })
    const sections = buildSections(rows, registry)
    expect(sections.map((section) => [section.id, section.title])).toEqual([['bot', '机器人']])
  })
})

describe('GET /api/settings', () => {
  it('answers the document it edits plus the grouped rows', async () => {
    const editor = new FakeEditor().add('super110-core', { override: { maxWorkers: 3 } })
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', order: 1, entries: ['super110-core'] })
    const { response, json } = await hit(panelOf({ configEditor: editor, registry }), {
      url: BASE + '/api/settings',
    })

    expect(response.status).toBe(200)
    expect(json).toMatchObject({
      documentPath: '/profiles/dev/cordis.patch.yml',
      sections: [
        {
          id: 'bot',
          title: '机器人',
          order: 1,
          entries: [{ ns: 'super110-core', value: { maxWorkers: 3 }, revision: revisionOf({ maxWorkers: 3 }) }],
        },
      ],
    })
  })

  it('never sends a secret, only its mask', async () => {
    const editor = new FakeEditor().add('super110-onebot', {
      override: { token: 'real-token', selfId: '10001' },
    })
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', order: 1, entries: ['super110-onebot'] })
    const { response, json } = await hit(panelOf({ configEditor: editor, registry }), { url: BASE + '/api/settings' })

    const sections = (json as { sections: { entries: { value: Record<string, unknown> }[] }[] }).sections
    expect(sections[0]?.entries[0]?.value).toEqual({ token: SECRET_MASK, selfId: '10001' })
    // The world, not the reply: the plaintext must not be anywhere in the bytes.
    expect(response.body).not.toContain('real-token')
  })

  it('leaves an empty secret empty, so a form can tell unset from hidden', async () => {
    const editor = new FakeEditor().add('super110-onebot', {
      override: { token: '', selfId: '10001' },
    })
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', order: 1, entries: ['super110-onebot'] })
    const { json } = await hit(panelOf({ configEditor: editor, registry }), { url: BASE + '/api/settings' })

    const sections = (json as { sections: { entries: { value: Record<string, unknown> }[] }[] }).sections
    // A mask means "there is something here you may not see". On a row running on
    // nothing — or on a credential borrowed from `gh` — that is a lie the person
    // cannot correct, because the field already looks filled in.
    expect(sections[0]?.entries[0]?.value).toEqual({ token: '', selfId: '10001' })
  })

  it('answers an empty document when the host has no config editor', async () => {
    const { response, json } = await hit(panelOf(), { url: BASE + '/api/settings' })
    expect(response.status).toBe(200)
    expect(json).toEqual({ documentPath: '', sections: [] })
  })
})

describe('POST /api/settings/:ns', () => {
  it('writes through the editor and answers the revision it landed on', async () => {
    const editor = new FakeEditor().add('super110-core', {
      inherited: { maxWorkers: 3 },
      override: { maxWorkers: 3 },
    })
    const before = revisionOf({ maxWorkers: 3 })
    const { response, json } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: { maxWorkers: 8 }, revision: before },
    })

    expect(response.status).toBe(200)
    expect(json).toEqual({ ok: true, revision: revisionOf({ maxWorkers: 8 }) })
    // The world: the document really holds the new config.
    expect(editor.rows[0]?.override).toEqual({ maxWorkers: 8 })
    expect(editor.applied).toEqual(['super110-core'])
  })

  it('saves what the page just read when the row is running on defaults', async () => {
    // The shape of every unconfigured row: nothing in the profile, everything
    // from the package. The editor hands the updater the *resolved* config, so a
    // fingerprint taken from the raw override can never match it — that is a
    // 409 on the first save of every row, which is exactly what the panel did.
    const editor = new FakeEditor().add('super110-core', { inherited: { maxWorkers: 3 } })
    // Registered, or `/api/settings` answers no sections at all and the request
    // below would send `revision: undefined` — which skips the check entirely and
    // makes this test pass without touching the bug it exists for.
    const registry = createSectionRegistry()
    registry.register({ id: 'bot', title: '机器人', order: 1, entries: ['super110-core'] })
    const read = await hit(panelOf({ configEditor: editor, registry }), { url: BASE + '/api/settings' })
    const entries = (read.json as { sections: { entries: { revision: string }[] }[] }).sections[0]?.entries
    const revision = entries?.[0]?.revision
    expect(typeof revision).toBe('string')

    const { response } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: { maxWorkers: 8 }, revision },
    })

    expect(response.status).toBe(200)
    expect(editor.rows[0]?.override).toEqual({ maxWorkers: 8 })
  })

  it('turns a stale revision into 409 and leaves the document alone', async () => {
    const editor = new FakeEditor().add('super110-core', { override: { maxWorkers: 3 } })
    const { response, json } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: { maxWorkers: 9 }, revision: 'ffffffffffff' },
    })

    expect(response.status).toBe(409)
    expect(json).toEqual({ error: 'conflict', message: '这行配置在别处被改过了，表单已经重读；刚才那一下没有写进去' })
    expect(editor.applied).toEqual([])
    expect(editor.rows[0]?.override).toEqual({ maxWorkers: 3 })
  })

  it('drops a mask that came back unchanged, so an untouched token survives the write', async () => {
    const editor = new FakeEditor().add('super110-onebot', {
      override: { token: 'real-token', listenGroups: ['1001'] },
    })
    const { response } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-onebot',
      method: 'POST',
      body: { patch: { token: SECRET_MASK, listenGroups: ['2002'] } },
    })

    expect(response.status).toBe(200)
    // The mask must never become the token; the real one is what stays written.
    expect(editor.rows[0]?.override).toEqual({ token: 'real-token', listenGroups: ['2002'] })
    expect(editor.written[0]).not.toMatchObject({ token: SECRET_MASK })
  })

  it('writes a secret a person actually retyped', async () => {
    const editor = new FakeEditor().add('super110-onebot', { override: { token: 'real-token' } })
    const { response } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-onebot',
      method: 'POST',
      body: { patch: { token: 'sk-rotated' } },
    })
    expect(response.status).toBe(200)
    expect(editor.rows[0]?.override).toEqual({ token: 'sk-rotated' })
  })

  it('refuses a row it has never heard of', async () => {
    const editor = new FakeEditor().add('super110-core')
    const { response } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-absent',
      method: 'POST',
      body: { patch: { maxWorkers: 9 } },
    })
    expect(response.status).toBe(404)
    expect(editor.applied).toEqual([])
  })

  it('refuses a row with no schema, because nothing can validate the patch', async () => {
    const editor = new FakeEditor().add('super110-core', { schema: undefined })
    const { response, json } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: { maxWorkers: 9 } },
    })
    expect(response.status).toBe(400)
    expect(json).toEqual({ error: 'this config row has no schema to edit' })
    expect(editor.applied).toEqual([])
  })

  it('refuses a body whose patch is not an object, before anything is written', async () => {
    const editor = new FakeEditor().add('super110-core')
    const { response, json } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: [] },
    })
    expect(response.status).toBe(400)
    expect(json).toEqual({ error: 'patch must be a JSON object' })
    expect(editor.written).toEqual([])
  })

  it('refuses a body that carries fields the route does not understand', async () => {
    const editor = new FakeEditor().add('super110-core')
    const { response } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: {}, revision: 'x', ns: 'super110-other' },
    })
    expect(response.status).toBe(400)
    expect(editor.written).toEqual([])
  })

  it('refuses a cross-origin config write, which is the one that rewrites the profile on disk', async () => {
    const editor = new FakeEditor().add('super110-core')
    const { response } = await hit(panelOf({ configEditor: editor }), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: { maxWorkers: 9 } },
      headers: { origin: 'http://evil.test', host: '127.0.0.1:3080' },
    })
    expect(response.status).toBe(403)
    expect(editor.written).toEqual([])
  })

  it('answers 503 when the deployment has nowhere to write config', async () => {
    const { response, json } = await hit(panelOf(), {
      url: BASE + '/api/settings/super110-core',
      method: 'POST',
      body: { patch: { maxWorkers: 9 } },
    })
    expect(response.status).toBe(503)
    expect(json).toEqual({ error: 'config editing is unavailable in this deployment' })
  })
})

describe('describeModels', () => {
  it('passes providers through with the efforts and default effort they publish', async () => {
    const catalog = await describeModels(new FakeLlm())
    expect(catalog.providers.map((provider) => provider.id)).toEqual(['gateway'])
    expect(catalog.providers[0]?.models).toEqual([
      { id: 'GLM5.2N', name: 'GLM 5.2', efforts: [{ id: 'high', name: '高' }], defaultEffort: 'high' },
      { id: 'plain', name: 'Plain', efforts: [] },
    ])
  })

  it('reports a route that refused to enumerate instead of hiding the working ones', async () => {
    const catalog = await describeModels(new FakeLlm())
    expect(catalog.failures).toEqual([{ provider: 'broken', message: '402 no credit' }])
  })
})

describe('GET /api/models', () => {
  it('passes the catalog through with the failures reported beside the providers', async () => {
    const { response, json } = await hit(panelOf({ llm: new FakeLlm() }), { url: BASE + '/api/models' })
    expect(response.status).toBe(200)
    const catalog = json as { providers: { id: string; models: unknown[] }[]; failures: unknown[] }
    expect(catalog.providers.map((provider) => provider.id)).toEqual(['gateway'])
    expect(catalog.providers[0]?.models.length).toBe(2)
    expect(catalog.failures).toEqual([{ provider: 'broken', message: '402 no credit' }])
  })

  it('answers an empty catalog when the host has no llm service', async () => {
    const { response, json } = await hit(panelOf(), { url: BASE + '/api/models' })
    expect(response.status).toBe(200)
    expect(json).toEqual({ providers: [], failures: [] })
  })
})
