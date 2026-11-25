import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { Config, inject, name, prepareStateDir, resolveStateDir } from '../src/index.ts'
import { sourceInstances } from '../src/bot-config.ts'
import { parseListSpec } from '../src/domain/list-spec.ts'

const scratch: string[] = []

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'super110-'))
  scratch.push(dir)
  return dir
}

describe('plugin identity', () => {
  it('exposes the name the bundle patch row attaches to', () => {
    expect(name).toBe('super110-core')
  })

  it('injects exactly the seams the resident session needs, so a profile lacking them skips the plugin instead of half-starting', () => {
    expect([...inject].sort()).toEqual(
      ['agents', 'subagents', 'permissionPresets', 'sessionTitle', 'systemPrompt', 'workspaceRegistry', 'tools'].sort(),
    )
  })
})

describe('Config', () => {
  it('only accepts instance ids that can round-trip through listening addresses', () => {
    const instances = sourceInstances(Schema.object({}))
    const input = { botId: 'alpha', credentials: {} }
    const [valid] = instances([{ ...input, id: 'support-1' }])
    expect(parseListSpec(`slack:${valid!.id}:group:room`)).toMatchObject({ instance: valid!.id })
    expect(() => instances([{ ...input, id: 'support:1' }])).toThrow()
  })

  it('ships every key the bundle patch seeds, and the same defaults', () => {
    const parsed = Config({}) as unknown as Record<string, unknown>
    expect(parsed.stateDir).toBe('')
    expect(parsed.maxWorkers).toBe(3)
    expect(parsed.heartbeatTimeoutMs).toBe(60_000)
    expect(parsed.workerTurnTimeoutMs).toBe(600_000)
    expect(parsed.backgroundJobLimitMs).toBe(1_800_000)
    expect(parsed.superTurnTimeoutMs).toBe(900_000)
    expect(parsed.maxToolRounds).toBe(20)
    expect(parsed.md2imgMaxMarkdownChars).toBe(8_000)
    expect(parsed.maxOutputTokens).toBe(32_768)
    expect(parsed.workerAgentPreset).toBe('super110-worker')
    // The route lives in the harness's own default-model row, not here, so this
    // config has no provider or model field at all — only the worker's effort,
    // which follows the parent turn until somebody chooses otherwise.
    expect(parsed.llmProvider).toBeUndefined()
    expect(parsed.llmModel).toBeUndefined()
    expect(parsed.superReasoningEffort).toBeUndefined()
    expect(parsed.workerReasoningEffort).toBe('')
    expect(parsed.owners).toEqual([])
    expect(parsed.admins).toEqual([])
    expect(parsed.permissionPolicy).toEqual({})
    // Listening defaults to nothing at all: an IM bot that answers every group
    // the account happens to sit in is a deployment accident waiting to happen.
    expect(parsed.listen).toEqual([])
  })

  it('rejects a worker reasoning strength the model does not publish', () => {
    expect(() => Config({ workerReasoningEffort: 'ultra' })).toThrow()
  })

  it('accepts an empty worker reasoning strength, which means "ask the parent"', () => {
    expect(Config({ workerReasoningEffort: '' })).toMatchObject({ workerReasoningEffort: '' })
  })

  it('rejects a worker count of zero', () => {
    expect(() => Config({ maxWorkers: 0 })).toThrow()
  })
})

describe('resolveStateDir', () => {
  it('prefers an absolute configured directory verbatim', () => {
    const dir = scratchDir()
    expect(resolveStateDir(dir, {})).toBe(dir)
  })

  it('resolves a relative configured directory against the cwd', () => {
    const resolved = resolveStateDir('state/super110', {})
    expect(isAbsolute(resolved)).toBe(true)
    expect(resolved.endsWith(join('state', 'super110'))).toBe(true)
  })

  it('falls back to DSH_HOME when nothing is configured', () => {
    expect(resolveStateDir('', { DSH_HOME: '/opt/dsh' })).toBe(join('/opt/dsh', 'super110'))
  })

  it('treats a blank DSH_HOME as absent rather than as the filesystem root', () => {
    const resolved = resolveStateDir('', { DSH_HOME: '   ' })
    expect(resolved.endsWith(join('.dsh', 'super110'))).toBe(true)
    expect(isAbsolute(resolved)).toBe(true)
  })
})

describe('prepareStateDir', () => {
  it('creates the state directory so later phases have somewhere to write', () => {
    const dir = join(scratchDir(), 'nested', 'super110')
    expect(prepareStateDir(dir)).toBe(dir)
    expect(statSync(dir).isDirectory()).toBe(true)
  })

  it('is idempotent, because every restart runs it again', () => {
    const dir = scratchDir()
    expect(prepareStateDir(dir)).toBe(dir)
    expect(prepareStateDir(dir)).toBe(dir)
  })
})
