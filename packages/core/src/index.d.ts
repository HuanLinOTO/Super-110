/**
 * Super-110 orchestration layer.
 *
 * The 110 in the name is the robot: eleven 「灵」, read as **十一灵**.
 * The Super in the name is not "better" — it is *above*: this layer sits on top
 * of the agents that do the work, dispatching to them and speaking for them.
 *
 * @module @super110/core
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
export * from './agent/message-source.ts';
export * from './agent/super-session.ts';
export * from './ingest/gate.ts';
export * from './outbound/reply.ts';
export * from './outbound/router.ts';
export * from './tools/reply.ts';
export * from './domain/model.ts';
export * from './domain/stage.ts';
export * from './domain/store.ts';
export * from './prompt/persona.ts';
export * from './service.ts';
export * from './agent/super-session.ts';
export * from './source/contract.ts';
export * from './source/registry.ts';
export declare const name = "super110-core";
/**
 * Every seam the resident session needs. Declaring them means the plugin simply
 * does not activate in a profile that lacks them, instead of half-starting.
 */
export declare const inject: string[];
export interface Config {
    /**
     * Where Super-110 keeps its state. Empty resolves to `<DSH_HOME>/super110`
     * so a shared repository never bakes in a machine-specific path.
     */
    stateDir: string;
    /** Worker slots. One extra reserved slot for a person is added on top. */
    maxWorkers: number;
    /** Watchdog: a ticket whose heartbeat is older than this is stalled. */
    heartbeatTimeoutMs: number;
    /** Watchdog: wall clock allowed for one worker turn. */
    workerTurnTimeoutMs: number;
    /** Watchdog: background jobs are reaped after this long. */
    backgroundJobLimitMs: number;
    /** Watchdog: a Super turn running longer than this is cancelled. */
    superTurnTimeoutMs: number;
    /** Tool rounds allowed in one Super turn. */
    maxToolRounds: number;
    /** Body text longer than this must go out as a `md2img` picture. */
    longDocMinChars: number;
    /** Markdown accepted by one `md2img` call. */
    md2imgMaxMarkdownChars: number;
    /** Character ceiling for a one-line conclusion. */
    replyMaxChars: number;
    /** Output token ceiling per request. Reasoning spends from the same budget. */
    maxOutputTokens: number;
    /** pi-ai provider route the two presets share. */
    llmProvider: string;
    /** Model id on that route. */
    llmModel: string;
    /** Reasoning strength for Super: `off` buys latency for replies. */
    superReasoningEffort: 'off' | 'low' | 'high';
    /** Reasoning strength for workers: `high` buys quality for the work. */
    workerReasoningEffort: 'off' | 'low' | 'high';
    /** Permission preset applied to the Super session. */
    permissionPreset: string;
    /** Owner uids: privileged operations and sensitive files. */
    owners: string[];
    /** Group ids Super-110 listens to. Empty means it listens to nothing. */
    allowGroups: string[];
    /** Private (direct message) uids Super-110 listens to. Empty means none. */
    allowPrivate: string[];
}
export declare const Config: Schema<Config>;
/**
 * Resolve the state directory: an explicit value wins; otherwise the profile's
 * `DSH_HOME` (falling back to `~/.dsh`) holds a `super110` directory.
 *
 * @param configured - the configured `stateDir`, possibly empty.
 * @param env - environment to read `DSH_HOME` from; injected for tests.
 * @returns an absolute directory path.
 */
export declare function resolveStateDir(configured: string, env?: NodeJS.ProcessEnv): string;
/**
 * Resolve the state directory and create it.
 *
 * Split from {@link apply} so the filesystem effect is testable without a
 * cordis context.
 *
 * @param configured - the configured `stateDir`, possibly empty.
 * @param env - environment to read `DSH_HOME` from.
 * @returns the absolute directory that now exists.
 */
export declare function prepareStateDir(configured: string, env?: NodeJS.ProcessEnv): string;
export declare function apply(ctx: Context, config: Config): void;
//# sourceMappingURL=index.d.ts.map