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
import type { Context } from '@deepseek-ai/cordis';
import { SuperSession } from './agent/super-session.ts';
import type { Config } from './index.ts';
import type { ThreadRef } from './domain/model.ts';
import { type DropReason } from './ingest/gate.ts';
import type { DeliverReceipt, InboundEvent, OutboundMessage, SourceFactory, SourceInfo } from './source/contract.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        super110: Super110;
    }
}
/** What happened to one inbound event. */
export type IngestOutcome = 'woken' | `dropped-${DropReason}`;
export interface OrchestratorOptions {
    readonly ctx: Context;
    readonly config: Config;
    readonly stateDir: string;
}
export declare class Orchestrator {
    private readonly options;
    private readonly sources;
    private readonly router;
    private readonly seen;
    private readonly replies;
    private readonly superSession;
    /** Threads this session has been spoken to in, keyed by thread key. */
    private readonly threads;
    /** Route disposers, so stopping an instance also stops it receiving replies. */
    private readonly unbinds;
    private lastThread;
    constructor(options: OrchestratorOptions);
    /** The live resident session, when one is open. */
    get session(): SuperSession;
    /** Open the resident session eagerly, so a failure surfaces at startup. */
    start(): Promise<void>;
    /** Register one source kind. */
    registerSource(factory: SourceFactory): () => Promise<void>;
    /** Registered kinds with their live instances. */
    listSources(): SourceInfo[];
    /**
     * Start one configured source instance and route its replies.
     *
     * @param kind - registered kind name.
     * @param instance - instance name from configuration.
     * @param config - the instance's own configuration.
     */
    startSource(kind: string, instance: string, config: unknown): Promise<void>;
    /** Stop one source instance and release its routes. */
    stopSource(kind: string, instance: string): Promise<void>;
    /**
     * Admit one inbound event.
     *
     * @param kind - source kind that reported it.
     * @param instance - that kind's instance name.
     * @param event - the normalized inbound event.
     * @returns what happened to it.
     */
    ingest(kind: string, instance: string, event: InboundEvent): Promise<IngestOutcome>;
    /** Deliver one outbound message through the source that owns the thread. */
    deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt>;
    /** Release every source route and the resident session. Idempotent. */
    dispose(): Promise<void>;
    private remember;
    /** Resolve a model-supplied hint: the full key, `channel:id`, or a bare id. */
    private findThread;
}
/** Options carried into the service shell. */
export interface Super110Options {
    readonly config: Config;
    readonly stateDir: string;
}
/** The service a plugin graph sees; it forwards to {@link Orchestrator}. */
export declare class Super110 extends Service {
    private readonly core;
    constructor(ctx: Context, options: Super110Options);
    get session(): SuperSession;
    start(): Promise<void>;
    registerSource(factory: SourceFactory): () => Promise<void>;
    listSources(): SourceInfo[];
    startSource(kind: string, instance: string, config: unknown): Promise<void>;
    stopSource(kind: string, instance: string): Promise<void>;
    ingest(kind: string, instance: string, event: InboundEvent): Promise<IngestOutcome>;
    deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt>;
    dispose(): Promise<void>;
}
//# sourceMappingURL=service.d.ts.map