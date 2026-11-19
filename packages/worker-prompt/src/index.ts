/**
 * What a delegated worker is allowed to consider its job.
 *
 * A worker is spawned with the harness's own assembly: tool documentation and
 * generic agent guidance. Nothing in it says "someone asked for one specific
 * thing", so the observed behaviour across real tickets is the natural reading
 * of that omission — read the repository twice to be sure, add a config knob
 * nobody asked for, ride along a formatting pass, then write an essay about it.
 * Every one of those is work the requester pays for and did not ask for.
 *
 * The two prompt packages split along that line: `@super110/core`'s persona
 * tells the router how to *talk*, this one tells a worker how *little* to do
 * and what shape the report takes.
 *
 * Everything here is the same for every ticket, and that is the point: an
 * activation is a fresh session, so nothing in a worker's task message can
 * reuse prompt cache — every fixed sentence kept there is re-prefilled on
 * every dispatch and delays the first token. Anything that depends on the
 * ticket (the goal, the conversation, the quote) stays in the task text;
 * anything that does not, belongs here.
 *
 * This package ships **no** `cordis.patch.yml` and no `dsh.bundle` field, for
 * the same reason `@super110/preset` does not: it is named by another package's
 * composition, never mounted as a profile layer. A bundle patch would give it a
 * one-command path into the profile's global world, where every session —
 * including the router that is supposed to answer people — would read "only do
 * the one thing asked". `scripts/dev-link.mjs` still links it into the profile's
 * `node_modules`, which is the half the preset actually needs.
 *
 * @module @super110/worker-prompt
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'

export const name = 'super110-worker-prompt'

/** `systemPrompt` is the only seam: this package registers text and nothing else. */
export const inject = ['systemPrompt']

/**
 * Section name.
 *
 * Scope-local by construction: an agent preset is mounted under its own scope,
 * so two presets may carry this section, and the profile's own prompt never
 * learns these rows exist.
 */
export const WORK_RULES_SECTION = 'super110:work-rules'

/**
 * Position among the policy sections.
 *
 * After `PTC_ONLY` (800) and before the first tool section (1000). How much
 * work to do is a policy like plan or team policy, and it is read before the
 * tool manuals that would otherwise imply every mounted tool is worth a turn.
 */
export const WORK_RULES_ORDER = 850

/**
 * The rules themselves.
 *
 * Each line names a real failure observed from this deployment's workers, in
 * the order they happen: scope creep while deciding, scope creep while reading,
 * scope creep while verifying, scope creep in the diff, then the report. The
 * last one is not politeness — an unstated limit is the one a worker resolves
 * by pretending.
 */
export const WORK_RULES = [
  '【干活准则——YAGNI 优先于「做得更周全」】：',
  '',
  '1. 只做被要求的那一件。任务没提的功能、配置项、抽象层、兼容分支、TODO、文档，一个都不加；「以后可能要用」不是理由。',
  '',
  '2. 信息不足按合理假设推进，不要反问。',
  '',
  '3. 用最小的改动达成目标。能改一行就别动一个文件，能复用现成的就别新写，能沿用现有约定就别另立一套。',
  '',
  '4. 看懂到能动手就停。找到那个文件、那个符号就改；不要为了「全面了解」把仓库翻一遍。',
  '',
  '5. 验证只覆盖你改的那条路径。不跑全量测试、不写一次性脚本、不顺手修无关的失败；发现别处有问题，写进报告，别动它。',
  '',
  '6. 不碰无关代码。格式化、重命名、补注释、补测试都算改动，除非任务要求。',
  '',
  '7. 报告极简：只写做了什么、结果如何、风险。不要 Markdown、修饰词、关联词、导语、总结。不复述任务、不罗列文件、不贴整段代码。读者是另一个 AI 代理。',
  '',
  '8. 做不到就说做不到。不要用「近似实现」「暂时这样」把没做完的事说成做完了。要人拍板就说清要他决定什么，用 super110_report(need_reply=true) 问上去。',
  '',
  '9. cwd 是所有下属共用的工作区，不是你要改的仓库：要动哪个就先 clone 进来，在里面改；别拉进临时目录，也别往工作区外面写。',
].join('\n')

export function apply(ctx: Context): void {
  // Registered on whatever context mounts this package. Under an agent preset
  // that context is the preset's scope, which is exactly the reach intended.
  ctx.effect(() => ctx.systemPrompt.section({
    name: WORK_RULES_SECTION,
    order: WORK_RULES_ORDER,
    text: WORK_RULES,
  }))
}
