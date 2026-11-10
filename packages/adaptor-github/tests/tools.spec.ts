import { describe, expect, it } from 'vitest'
import { describeToolContract } from '@super110/core'
import { githubTool, type GitHubCommandResult } from '../src/tools.ts'

/** Every call the tool made, so a test can assert on the environment too. */
interface Recorded {
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string | undefined
}

function recorder(answer: GitHubCommandResult | ((args: readonly string[]) => GitHubCommandResult)) {
  const seen: Recorded[] = []
  const run = async (args: readonly string[], env: NodeJS.ProcessEnv, cwd: string | undefined): Promise<GitHubCommandResult> => {
    seen.push({ args, env, cwd })
    return typeof answer === 'function' ? answer(args) : answer
  }
  return { seen, run }
}

describeToolContract({ describe, it }, {
  label: 'github',
  tool: githubTool({ token: () => undefined, run: recorder({ code: 0, stdout: '', stderr: '' }).run }),
})

describe('github', () => {
  it('runs the words it was given, with no shell in between', async () => {
    const rec = recorder({ code: 0, stdout: '3\n', stderr: '' })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    const result = (await tool.execute({ args: ['pr', 'list', '--repo', 'acme/widgets', '--json', 'number'] })) as Record<string, unknown>
    expect(result['ok']).toBe(true)
    expect(result['stdout']).toBe('3\n')
    // An array, never a joined string: a comment body containing `; rm -rf`
    // stays one argument instead of becoming a second command.
    expect(rec.seen[0]?.args).toEqual(['pr', 'list', '--repo', 'acme/widgets', '--json', 'number'])
  })

  it('reports a nonzero exit instead of throwing a turn away', async () => {
    const rec = recorder({ code: 4, stdout: '', stderr: 'no pull requests found' })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    const result = (await tool.execute({ args: ['pr', 'view', '9'] })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['code']).toBe(4)
    expect(result['stderr']).toBe('no pull requests found')
  })

  it('says gh is missing rather than claiming the command failed', async () => {
    const rec = recorder({ code: 1, stdout: '', stderr: 'gh is not installed', missing: true })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    const result = (await tool.execute({ args: ['pr', 'list'] })) as Record<string, unknown>
    expect(result['reason']).toBe('no-gh')
    expect(String(result['message'])).toContain('gh')
  })

  it('refuses an empty command line', async () => {
    const rec = recorder({ code: 0, stdout: '', stderr: '' })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    const result = (await tool.execute({ args: [] })) as Record<string, unknown>
    expect(result['reason']).toBe('empty')
    expect(rec.seen).toEqual([])
  })

  it('authenticates with the configured token when there is one', async () => {
    const rec = recorder({ code: 0, stdout: '', stderr: '' })
    const tool = githubTool({ token: () => 'ghp_secret', run: rec.run })
    await tool.execute({ args: ['api', '/user'] })
    expect(rec.seen[0]?.env.GH_TOKEN).toBe('ghp_secret')
  })

  it("leaves gh's own credential alone when nothing is configured", async () => {
    const rec = recorder({ code: 0, stdout: '', stderr: '' })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    await tool.execute({ args: ['api', '/user'] })
    // Setting GH_TOKEN to an empty string would *replace* the keyring credential
    // with nothing, which fails in a way that looks like a permissions problem.
    expect(rec.seen[0]?.env.GH_TOKEN).toBeUndefined()
  })

  it('disables prompts, because there is no terminal on the other end', async () => {
    const rec = recorder({ code: 0, stdout: '', stderr: '' })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    await tool.execute({ args: ['repo', 'view'] })
    expect(rec.seen[0]?.env.GH_PROMPT_DISABLED).toBe('1')
    expect(rec.seen[0]?.env.GH_PAGER).toBe('cat')
  })

  it('cuts output a context could not hold, and says so', async () => {
    const huge = 'x'.repeat(50_000)
    const rec = recorder({ code: 0, stdout: huge, stderr: '' })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    const result = (await tool.execute({ args: ['pr', 'diff', '1'] })) as Record<string, unknown>
    expect(result['truncated']).toBe(true)
    expect(String(result['stdout'])).toContain('被截掉了')
    expect(String(result['stdout']).length).toBeLessThan(50_000)
  })

  it('runs where it was told, so --repo can be left off', async () => {
    const rec = recorder({ code: 0, stdout: '', stderr: '' })
    const tool = githubTool({ token: () => undefined, cwd: () => '/default', run: rec.run })
    await tool.execute({ args: ['pr', 'list'], repo_dir: '/checkout' })
    expect(rec.seen[0]?.cwd).toBe('/checkout')
  })

  it('reports a command that outlived its deadline', async () => {
    const rec = recorder({ code: 1, stdout: '', stderr: '', timedOut: true })
    const tool = githubTool({ token: () => undefined, run: rec.run })
    const result = (await tool.execute({ args: ['run', 'watch'], timeout_ms: 1000 })) as Record<string, unknown>
    expect(result['reason']).toBe('timeout')
    expect(String(result['message'])).toContain('1000ms')
  })
})
