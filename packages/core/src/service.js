/**
 * The orchestration core, and the `ctx.super110` shell around it.
 *
 * {@link Orchestrator} holds every decision and depends on a plain context
 * object, so its behaviour is testable without booting cordis. {@link Super110}
 * is the thin service a plugin graph sees: it forwards, and owns nothing.
 *
 * Three responsibilities, in this order of importance:
 *
 * 1. **Admission.** A message reaches the model only after the deterministic
 *    gate says it may. Everything else is dropped with a recorded reason.
 * 2. **Interruption.** A person's new message outranks whatever the model was
 *    doing. The running turn is cancelled (queued work kept) and the message is
 *    handed over immediately — a bot that makes people wait for a slow tool call
 *    has the priorities backwards.
 * 3. **Registration.** Sources and tools attach here, so a new platform or a new
 *    capability is a package, not an edit to this file.
 *
 * @module @super110/core/service
 */
import { Service } from '@deepseek-ai/cordis';
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm';
import { SuperSession } from "./agent/super-session.js";
import { threadKey } from "./domain/model.js";
import { decideIngest, SeenTriggers } from "./ingest/gate.js";
import { ReplyOrchestrator } from "./outbound/reply.js";
import { SourceRouter } from "./outbound/router.js";
import { renderInbound } from "./prompt/persona.js";
import { SourceRegistry } from "./source/registry.js";
import { replyTool } from "./tools/reply.js";
export class Orchestrator {
    options;
    sources = new SourceRegistry();
    router = new SourceRouter();
    seen = new SeenTriggers();
    replies;
    superSession;
    /** Threads this session has been spoken to in, keyed by thread key. */
    threads = new Map();
    /** Route disposers, so stopping an instance also stops it receiving replies. */
    unbinds = new Map();
    lastThread;
    constructor(options) {
        this.options = options;
        const { ctx, config } = options;
        this.replies = new ReplyOrchestrator(this.router, {
            replyMaxChars: config.replyMaxChars,
            longDocMinChars: config.longDocMinChars,
        });
        this.superSession = new SuperSession({
            ctx,
            stateDir: options.stateDir,
            llmProvider: config.llmProvider,
            llmModel: config.llmModel,
            reasoningEffort: config.superReasoningEffort,
            maxTokens: config.maxOutputTokens,
            owners: config.owners,
            permissionPreset: config.permissionPreset,
            installTools: (agentCtx) => {
                agentCtx.tools.register(replyTool({
                    orchestrator: this.replies,
                    currentThread: () => this.lastThread,
                    resolveThread: (hint) => this.findThread(hint),
                }));
            },
        });
    }
    /** The live resident session, when one is open. */
    get session() {
        return this.superSession;
    }
    /** Open the resident session eagerly, so a failure surfaces at startup. */
    async start() {
        await this.superSession.ensure();
    }
    /** Register one source kind. */
    registerSource(factory) {
        return this.sources.register(factory);
    }
    /** Registered kinds with their live instances. */
    listSources() {
        return this.sources.list();
    }
    /**
     * Start one configured source instance and route its replies.
     *
     * @param kind - registered kind name.
     * @param instance - instance name from configuration.
     * @param config - the instance's own configuration.
     */
    async startSource(kind, instance, config) {
        const host = {
            ingest: async (event) => {
                await this.ingest(kind, instance, event);
            },
            log: (level, message, detail) => {
                const line = `[super110/${kind}/${instance}] ${message}`;
                if (level === 'error')
                    console.error(line, detail ?? '');
                else if (level === 'warn')
                    console.warn(line, detail ?? '');
            },
        };
        // Route first, start second: a source that ingests during start() must
        // already have somewhere for the reply to go.
        const source = await this.sources.create(kind, instance, config, host);
        const unbind = this.router.bind(kind, instance, source);
        try {
            await this.sources.activate(source);
            this.unbinds.set(`${kind}/${instance}`, unbind);
        }
        catch (error) {
            unbind();
            throw error;
        }
    }
    /** Stop one source instance and release its routes. */
    async stopSource(kind, instance) {
        const key = `${kind}/${instance}`;
        this.unbinds.get(key)?.();
        this.unbinds.delete(key);
        await this.sources.stop(kind, instance);
    }
    /**
     * Admit one inbound event.
     *
     * @param kind - source kind that reported it.
     * @param instance - that kind's instance name.
     * @param event - the normalized inbound event.
     * @returns what happened to it.
     */
    async ingest(kind, instance, event) {
        const trigger = {
            ...event,
            id: `${kind}/${instance}/${event.eventId}`,
            receivedAt: Date.now(),
        };
        const config = this.options.config;
        const decision = decideIngest({
            trigger,
            policy: { allowGroups: config.allowGroups, allowPrivate: config.allowPrivate },
            seen: this.seen,
        });
        if (decision.action === 'drop')
            return `dropped-${decision.reason}`;
        this.seen.add(trigger.id);
        this.remember(trigger.thread);
        const handle = await this.superSession.ensure();
        const agent = handle.agent;
        if (agent.status === 'running') {
            // Queued work is kept: the person's message joins the next turn instead of
            // discarding whatever the model had already accepted.
            agent.cancel({ kind: 'user' }, { keepInbox: true });
        }
        agent.followup(createUserMessage({
            content: [
                {
                    type: 'text',
                    text: renderInbound({
                        thread: trigger.thread,
                        sender: trigger.sender,
                        text: trigger.text,
                        addressed: trigger.addressed,
                        at: trigger.receivedAt,
                    }),
                },
            ],
            source: {
                kind: 'super110',
                form: 'notice',
                summary: boundContextSummary(`${trigger.thread.channel} ${trigger.thread.channelId} ← ${trigger.sender.name}`),
                sourceKind: trigger.thread.source,
                threadKey: threadKey(trigger.thread),
                addressed: trigger.addressed,
            },
        }));
        return 'woken';
    }
    /** Deliver one outbound message through the source that owns the thread. */
    async deliver(thread, message) {
        return this.router.deliver(thread, message);
    }
    /** Release every source route and the resident session. Idempotent. */
    async dispose() {
        for (const [key, unbind] of this.unbinds) {
            unbind();
            this.unbinds.delete(key);
        }
        await this.superSession.dispose();
    }
    remember(thread) {
        this.lastThread = thread;
        this.threads.set(threadKey(thread), thread);
    }
    /** Resolve a model-supplied hint: the full key, `channel:id`, or a bare id. */
    findThread(hint) {
        const trimmed = hint.trim();
        if (trimmed === '')
            return undefined;
        for (const [key, thread] of this.threads) {
            if (key === trimmed)
                return thread;
            if (`${thread.source}/${thread.instance}/${thread.channel}:${thread.channelId}` === trimmed)
                return thread;
            if (`${thread.channel}:${thread.channelId}` === trimmed)
                return thread;
            if (thread.channelId === trimmed)
                return thread;
        }
        return undefined;
    }
}
/** The service a plugin graph sees; it forwards to {@link Orchestrator}. */
export class Super110 extends Service {
    core;
    constructor(ctx, options) {
        super(ctx, 'super110');
        this.core = new Orchestrator({ ctx, config: options.config, stateDir: options.stateDir });
    }
    get session() {
        return this.core.session;
    }
    start() {
        return this.core.start();
    }
    registerSource(factory) {
        return this.core.registerSource(factory);
    }
    listSources() {
        return this.core.listSources();
    }
    startSource(kind, instance, config) {
        return this.core.startSource(kind, instance, config);
    }
    stopSource(kind, instance) {
        return this.core.stopSource(kind, instance);
    }
    ingest(kind, instance, event) {
        return this.core.ingest(kind, instance, event);
    }
    deliver(thread, message) {
        return this.core.deliver(thread, message);
    }
    dispose() {
        return this.core.dispose();
    }
}
//# sourceMappingURL=service.js.map