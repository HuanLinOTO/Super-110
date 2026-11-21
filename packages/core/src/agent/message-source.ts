/**
 * Attribution for input Super-110 injects into the Super session.
 *
 * The source map is merge-extensible, so a plugin names its own kind instead of
 * pretending to be `user`. That keeps the transcript honest: a line a source
 * delivered says so, and re-reading history never mistakes injected context for
 * something a person typed.
 *
 * @module @super110/core/agent/message-source
 */

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    super110External: { readonly kind: 'super110External'; readonly requestKey: string }
    /** One inbound IM message handed to the Super session. */
    super110: {
      readonly kind: 'super110'
      /** A one-line account of what arrived. */
      readonly form: 'notice'
      readonly summary: string
      /** Which source kind produced it (`onebot`); `super110` for the kernel's own notices. */
      readonly sourceKind: string
      /** Source-level thread identity, when it came from a thread. */
      readonly threadKey?: string
      /** Whether a person was talking to the bot; absent on the kernel's own notices. */
      readonly addressed?: boolean
    }
  }
}

export {}
