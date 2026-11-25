import Schema from '@deepseek-ai/schemastery'

export const DEFAULT_BOT_ID = 'default'
export const BOT_ID_PATTERN = /^(?!.*--)[a-z0-9][a-z0-9-]{0,47}$/

export interface BotConfig {
  id: string
  name?: string
  persona?: string
  model?: { provider: string; model: string } | undefined
  sources?: string[] | undefined
  permissions?: { preset?: string; policy?: Record<string, string> | undefined } | undefined
}

export const BotConfig: Schema<BotConfig> = Schema.object({
  id: Schema.string().pattern(BOT_ID_PATTERN).required(),
  name: Schema.string(),
  persona: Schema.string(),
  model: Schema.union([Schema.const(undefined), Schema.object({
    provider: Schema.string().required(),
    model: Schema.string().required(),
  })]),
  sources: Schema.union([Schema.const(undefined), Schema.array(Schema.string().pattern(/^[^/]+\/[^/]+$/))]),
  permissions: Schema.union([Schema.const(undefined), Schema.object({
    preset: Schema.string(),
    policy: Schema.union([Schema.const(undefined), Schema.dict(Schema.string())]),
  })]),
})

export interface SourceInstance<C> {
  id: string
  botId: string
  credentials: C
}

export function sourceInstances<C>(credentials: Schema<C>): Schema<SourceInstance<C>[]> {
  return Schema.array(Schema.object({
    id: Schema.string().pattern(/^[^/:\s]+$/).required(),
    botId: Schema.string().pattern(BOT_ID_PATTERN).required(),
    credentials: credentials.required(),
  }))
}
