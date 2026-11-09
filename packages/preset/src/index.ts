/**
 * Declare one Super-110 agent preset.
 *
 * dsh ships `@deepseek-ai/dsh-agent-preset`, which does exactly this, and the
 * package exists anyway for one reason: a settings row is identified by its
 * *package*, so two presets declared by the same package render as two identical
 * cards carrying dsh's generic "Agent 预设定义" and a package name that is not
 * ours. Owning the row is the only way the two cards can say what they are.
 *
 * It is deliberately a default-exported class instead of our usual
 * `name`/`inject`/`Config`/`apply` module. Two things have to sit on the plugin
 * *object* rather than inside its body, and neither survives a plain function:
 *
 * - `EntryGroup.key`, which tells the loader to keep the children of
 *   `plugins` unevaluated so their own `!!js` expressions run when they mount;
 * - `Service.init`, which yields the registry's disposer so the preset is
 *   withdrawn when this row is.
 *
 * @module @super110/preset
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { EntryGroup } from '@deepseek-ai/cordis-plugin-loader'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import Schema from '@deepseek-ai/schemastery'

export type Config = PresetDefinition

export default class Super110Preset {
  static inject = ['agentPresets']

  /** Keep `!!js` inside `plugins` for the child plugins to evaluate. */
  static readonly [EntryGroup.key] = true

  static Config: Schema<Config> = Schema.object({
    id: Schema.string().required(),
    name: Schema.string(),
    description: Schema.string(),
    order: Schema.number(),
    // Each child plugin owns its own schema and the registry validates the entry
    // structure; anything narrower here would reject an unevaluated expression.
    plugins: Schema.array(Schema.any()).required(),
  }) as Schema<Config>

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  async *[Service.init]() {
    yield await this.ctx.agentPresets.register(this.config)
  }
}
