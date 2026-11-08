/**
 * Super-110 orchestration layer.
 *
 * The 110 in the name is the robot: eleven 「灵」, read as **十一灵**.
 * The Super in the name is not "better" — it is *above*: this layer sits on top
 * of the agents that do the work, dispatching to them and speaking for them.
 *
 * @module @super110/core
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { Super110 } from "./service.js";
export * from "./agent/message-source.js";
export * from "./agent/super-session.js";
export * from "./ingest/gate.js";
export * from "./outbound/reply.js";
export * from "./outbound/router.js";
export * from "./tools/reply.js";
export * from "./domain/model.js";
export * from "./domain/stage.js";
export * from "./domain/store.js";
export * from "./prompt/persona.js";
export * from "./service.js";
export * from "./agent/super-session.js";
export * from "./source/contract.js";
export * from "./source/registry.js";
export const name = 'super110-core';
/**
 * Every seam the resident session needs. Declaring them means the plugin simply
 * does not activate in a profile that lacks them, instead of half-starting.
 */
export const inject = ['agents', 'workspaceRegistry', 'permissionPresets', 'sessionTitle', 'systemPrompt'];
export const Config = Schema.object({
    stateDir: Schema.string().default(''),
    maxWorkers: Schema.natural().min(1).max(16).default(3),
    heartbeatTimeoutMs: Schema.natural().min(1000).default(60_000),
    workerTurnTimeoutMs: Schema.natural().min(1000).default(600_000),
    backgroundJobLimitMs: Schema.natural().min(1000).default(1_800_000),
    superTurnTimeoutMs: Schema.natural().min(1000).default(900_000),
    maxToolRounds: Schema.natural().min(1).max(200).default(20),
    longDocMinChars: Schema.natural().min(1).default(200),
    md2imgMaxMarkdownChars: Schema.natural().min(1).default(8_000),
    replyMaxChars: Schema.natural().min(1).default(60),
    maxOutputTokens: Schema.natural().min(1).default(32_768),
    llmProvider: Schema.string().default('super110-gateway'),
    llmModel: Schema.string().default('GLM5.2N'),
    superReasoningEffort: Schema.union(['off', 'low', 'high']).default('off'),
    workerReasoningEffort: Schema.union(['off', 'low', 'high']).default('high'),
    permissionPreset: Schema.string().default('workspace-write'),
    owners: Schema.array(Schema.string()).default([]),
    allowGroups: Schema.array(Schema.string()).default([]),
    allowPrivate: Schema.array(Schema.string()).default([]),
});
/**
 * Resolve the state directory: an explicit value wins; otherwise the profile's
 * `DSH_HOME` (falling back to `~/.dsh`) holds a `super110` directory.
 *
 * @param configured - the configured `stateDir`, possibly empty.
 * @param env - environment to read `DSH_HOME` from; injected for tests.
 * @returns an absolute directory path.
 */
export function resolveStateDir(configured, env = process.env) {
    const trimmed = configured.trim();
    if (trimmed.length > 0)
        return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
    const home = env.DSH_HOME && env.DSH_HOME.trim().length > 0 ? env.DSH_HOME : join(homedir(), '.dsh');
    return join(home, 'super110');
}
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
export function prepareStateDir(configured, env = process.env) {
    const dir = resolveStateDir(configured, env);
    mkdirSync(dir, { recursive: true });
    return dir;
}
export function apply(ctx, config) {
    const stateDir = prepareStateDir(config.stateDir);
    const service = new Super110(ctx, { config, stateDir });
    // Open the resident session eagerly: it is the address every inbound message
    // goes to, so a failed open must be visible at startup rather than on the
    // first message. The disposer covers both the pending open and the handle.
    ctx.effect(() => {
        let disposed = false;
        void service.start().catch((error) => {
            if (!disposed)
                console.warn('[super110] resident session open failed:', error);
        });
        return async () => {
            disposed = true;
            await service.dispose();
        };
    });
}
//# sourceMappingURL=index.js.map