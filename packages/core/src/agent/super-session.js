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
import { join } from 'node:path';
import { brandString } from '@deepseek-ai/dsh-brand';
import "./message-source.js";
import { IDENTITY_RULE, PERSONA, PERSONA_SECTION, SEND_RULES, renderOwnerRule, } from "../prompt/persona.js";
/** Durable identity of the resident session; stable across restarts on purpose. */
export const SUPER_SESSION_ID = 'super110-super';
/** Title shown in the WebUI session list. */
export const SUPER_SESSION_TITLE = '十一灵';
/** Section orders are absolute and spaced, so a later section can slot between. */
const ORDER = { send: 1, identity: 2, owner: 3 };
export class SuperSession {
    options;
    handle;
    opening;
    disposal;
    constructor(options) {
        this.options = options;
    }
    /** The live session, once {@link ensure} has run. */
    peek() {
        return this.handle?.agent;
    }
    /**
     * Open the resident session, or return the one already open.
     *
     * Concurrent callers share one attempt: two inbound messages racing at
     * startup must not each create a session.
     *
     * @returns the live handle.
     */
    async ensure() {
        if (this.handle)
            return this.handle;
        if (!this.opening) {
            this.opening = this.open().finally(() => {
                this.opening = undefined;
            });
        }
        return this.opening;
    }
    /** Release the session. Idempotent; the next {@link ensure} opens a fresh one. */
    async dispose() {
        if (this.disposal)
            return this.disposal;
        const handle = this.handle;
        this.handle = undefined;
        this.disposal = (async () => {
            if (handle)
                await handle.dispose();
        })().finally(() => {
            this.disposal = undefined;
        });
        return this.disposal;
    }
    async open() {
        const { ctx, stateDir } = this.options;
        const sessionId = brandString(SUPER_SESSION_ID);
        const workspace = await ctx.workspaceRegistry.create(join(stateDir, 'super'));
        const agentOptions = {
            provider: this.options.llmProvider,
            model: this.options.llmModel,
            reasoningEffort: this.options.reasoningEffort,
            maxTokens: this.options.maxTokens,
        };
        const setup = (agentCtx) => {
            this.installPrompt(agentCtx);
            this.options.installTools?.(agentCtx);
        };
        let handle;
        try {
            // A resumed session keeps its history; only the first boot creates one.
            handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
        }
        catch {
            handle = await ctx.agents.create({
                sessionId,
                agentOptions,
                meta: { cwd: workspace.path },
                setup,
            });
        }
        try {
            // attachSession is how the session shows up in the WebUI sidebar. A resume
            // may already have it attached, which is not an error.
            await workspace.attachSession(sessionId).catch(() => undefined);
            ctx.permissionPresets.set(handle.agent.session, this.options.permissionPreset);
            ctx.sessionTitle.rename(handle.agent.session, SUPER_SESSION_TITLE);
        }
        catch (error) {
            await handle.dispose().catch(() => undefined);
            throw error;
        }
        this.handle = handle;
        return handle;
    }
    /**
     * Install the prompt sections on the agent's own scope.
     *
     * The persona section is scope-only — registering it globally collides with
     * the prompt registry's own default — so it belongs here rather than in the
     * plugin's `apply`.
     */
    installPrompt(agentCtx) {
        const prompt = agentCtx.systemPrompt;
        prompt.section({
            name: PERSONA_SECTION,
            order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
            text: PERSONA,
        });
        prompt.section({ name: 'super110:send-rules', order: ORDER.send, text: SEND_RULES });
        prompt.section({ name: 'super110:identity', order: ORDER.identity, text: IDENTITY_RULE });
        const owner = renderOwnerRule(this.options.owners);
        if (owner !== '')
            prompt.section({ name: 'super110:owner', order: ORDER.owner, text: owner });
    }
}
//# sourceMappingURL=super-session.js.map