/**
 * The one resident session that is Super-110.
 *
 * Everything a person says lands here, from every group on every platform, and
 * nothing else may create a second one — that shared context is the point: the
 * bot remembers a conversation in one group while working in another. The
 * session is not disposable state, so it is resumed rather than recreated after
 * a restart; identity is a fixed, durable id.
 *
 * @module @super110/core/agent/super-session
 */
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import './message-source.ts';
/** Durable identity of the resident session; stable across restarts on purpose. */
export declare const SUPER_SESSION_ID = "super110-super";
/** Title shown in the WebUI session list. */
export declare const SUPER_SESSION_TITLE = "\u5341\u4E00\u7075";
export interface SuperSessionOptions {
    readonly ctx: Context;
    readonly stateDir: string;
    readonly llmProvider: string;
    readonly llmModel: string;
    readonly reasoningEffort: 'off' | 'low' | 'high';
    readonly maxTokens: number;
    readonly owners: readonly string[];
    readonly permissionPreset: string;
    /**
     * Install the agent-scoped tools. Called inside `setup`, so a registration
     * lives exactly as long as this session does and a re-open installs a fresh
     * set instead of stacking a second one.
     */
    readonly installTools?: (agentCtx: Context) => void;
}
export declare class SuperSession {
    private readonly options;
    private handle;
    private opening;
    private disposal;
    constructor(options: SuperSessionOptions);
    /** The live session, once {@link ensure} has run. */
    peek(): Agent | undefined;
    /**
     * Open the resident session, or return the one already open.
     *
     * Concurrent callers share one attempt: two inbound messages racing at
     * startup must not each create a session.
     *
     * @returns the live handle.
     */
    ensure(): Promise<AgentHandle>;
    /** Release the session. Idempotent; the next {@link ensure} opens a fresh one. */
    dispose(): Promise<void>;
    private open;
    /**
     * Install the prompt sections on the agent's own scope.
     *
     * The persona section is scope-only — registering it globally collides with
     * the prompt registry's own default — so it belongs here rather than in the
     * plugin's `apply`.
     */
    private installPrompt;
}
//# sourceMappingURL=super-session.d.ts.map