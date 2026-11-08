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
        /** One inbound IM message handed to the Super session. */
        super110: {
            readonly kind: 'super110';
            /** A one-line account of what arrived. */
            readonly form: 'notice';
            readonly summary: string;
            /** Which source kind produced it (`onebot`). */
            readonly sourceKind: string;
            /** Source-level thread identity, when it came from a thread. */
            readonly threadKey: string;
            /** Whether this was a wake (addressed to the bot) or ambient traffic. */
            readonly addressed: boolean;
        };
    }
}
export {};
//# sourceMappingURL=message-source.d.ts.map