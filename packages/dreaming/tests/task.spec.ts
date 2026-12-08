import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { RawEvent } from '../src/collect.ts'
import type { DreamHost } from '../src/index.ts'
import { DreamEngine, autoDreamDue, createTaskRegistry, dreamPaths, localDate, type DreamTask } from '../src/index.ts'

const CONFIG = { idleDays: 3, lookbackDays: 3, maxEvents: 100, maxTokens: 1000, model: '' }
const NOW = Date.UTC(2026, 11, 6, 20, 0, 0)
const DATE = localDate(NOW)

function hostAt(stateDir: string, over: Partial<DreamHost> = {}): DreamHost {
  return {
    stateDirOf: () => stateDir,
    sessionIdOf: () => 'super110-super',
    ownersOf: () => ['onebot:10001'],
    botNameOf: () => '十一灵',
    events: async (): Promise<RawEvent[]> => [
      { seq: 1, at: NOW - 1000, type: 'user', text: 'sender="小明(10001)" 太长了' },
    ],
    tickets: () => [],
    runAgent: async () => {},
    ...over,
  }
}

/** A task that runs, writes one change, and does nothing else. */
function fakeTask(id: string, over: Partial<DreamTask> = {}): DreamTask {
  return {
    id,
    title: id,
    due: () => ['有人叫'],
    input: () => '# 输入\n',
    prompt: () => 'task:' + id,
    apply: () => [{ action: 'add', topic: id, ok: true, detail: 'ok' }],
    ...over,
  }
}

describe('createTaskRegistry', () => {
  it('keeps registration order and forgets a disposed task', () => {
    const registry = createTaskRegistry()
    const stop = registry.add(fakeTask('a'))
    registry.add(fakeTask('b'))
    expect(registry.list().map((task) => task.id)).toEqual(['a', 'b'])
    stop()
    expect(registry.list().map((task) => task.id)).toEqual(['b'])
  })

  it('refuses two tasks with one id', () => {
    // They would share a folder and a marker, and the second would silently read
    // the first one's output.
    const registry = createTaskRegistry()
    registry.add(fakeTask('a'))
    expect(() => registry.add(fakeTask('a'))).toThrow('做梦任务 a 已经注册过了')
  })
})

describe('DreamEngine with several tasks', () => {
  it('runs every task that is due and gives each its own folders', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-tasks-'))
    const written: string[] = []
    const host = hostAt(dir, {
      runAgent: async ({ prompt }) => {
        const id = prompt.replace('task:', '')
        written.push(id)
        const paths = dreamPaths(dir, DATE, id)
        mkdirSync(paths.dir, { recursive: true })
        writeFileSync(paths.output, '## 变更 1\n', 'utf8')
      },
    })
    const result = await new DreamEngine(host, CONFIG, () => NOW, () => [fakeTask('a'), fakeTask('b')]).run()
    expect(written).toEqual(['a', 'b'])
    expect(result.tasks?.map((task) => task.id)).toEqual(['a', 'b'])
    // Each marker closes only its own task's night.
    expect(readFileSync(dreamPaths(dir, DATE, 'a').marker, 'utf8')).toBe(String(NOW))
    expect(readFileSync(dreamPaths(dir, DATE, 'b').marker, 'utf8')).toBe(String(NOW))
    rmSync(dir, { recursive: true, force: true })
  })

  it('skips a task whose window holds nothing for it, without costing the others', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-tasks-'))
    const host = hostAt(dir, {
      runAgent: async ({ prompt }) => {
        const id = prompt.replace('task:', '')
        const paths = dreamPaths(dir, DATE, id)
        mkdirSync(paths.dir, { recursive: true })
        writeFileSync(paths.output, '## 变更 1\n', 'utf8')
      },
    })
    const quiet = fakeTask('quiet', { input: () => undefined })
    const result = await new DreamEngine(host, CONFIG, () => NOW, () => [quiet, fakeTask('loud')]).run()
    expect(result.tasks?.find((task) => task.id === 'quiet')).toEqual({
      id: 'quiet',
      title: 'quiet',
      ran: false,
      reason: '这一轮没有它关心的事',
      candidates: '',
      wrote: false,
    })
    expect(result.tasks?.find((task) => task.id === 'loud')?.ran).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('lets one task fail without taking the night down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-tasks-'))
    const host = hostAt(dir, {
      runAgent: async ({ prompt }) => {
        const id = prompt.replace('task:', '')
        if (id === 'broken') throw new Error('provider 401')
        const paths = dreamPaths(dir, DATE, id)
        mkdirSync(paths.dir, { recursive: true })
        writeFileSync(paths.output, '## 变更 1\n', 'utf8')
      },
    })
    const result = await new DreamEngine(host, CONFIG, () => NOW, () => [fakeTask('broken'), fakeTask('fine')]).run()
    const broken = result.tasks?.find((task) => task.id === 'broken')
    expect(broken?.ran).toBe(false)
    expect(broken?.reason).toContain('provider 401')
    expect(result.tasks?.find((task) => task.id === 'fine')?.ran).toBe(true)
    // A failed task has no marker: tomorrow it gets another chance.
    expect(() => readFileSync(dreamPaths(dir, DATE, 'broken').marker, 'utf8')).toThrow()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reports nothing due when every task has closed its own night', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-tasks-'))
    const paths = dreamPaths(dir, DATE, 'a')
    mkdirSync(join(paths.marker, '..'), { recursive: true })
    writeFileSync(paths.marker, String(NOW - 60 * 60 * 1000), 'utf8')
    const host = hostAt(dir, {
      runAgent: async () => {
        throw new Error('should not run')
      },
    })
    const closed = fakeTask('a', { due: () => [] })
    const result = await new DreamEngine(host, CONFIG, () => NOW, () => [closed]).run()
    expect(result.ran).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('autoDreamDue with per-task state', () => {
  it('opens the night for the task that has not run, not for the one that has', () => {
    const earlier = NOW - 3 * 86_400_000
    const state = {
      inboxLines: 1,
      topics: 1,
      dueReasons: ['x'],
      lastSuccessAt: NOW - 60 * 60 * 1000,
      tasks: [
        { id: 'a', title: 'a', dueReasons: ['x'], lastSuccessAt: NOW - 60 * 60 * 1000 },
        { id: 'b', title: 'b', dueReasons: ['y'], lastSuccessAt: earlier },
      ],
    }
    expect(autoDreamDue(state, NOW)).toBe(true)
    expect(autoDreamDue({ ...state, tasks: [state.tasks[0]!] }, NOW)).toBe(false)
  })
})
