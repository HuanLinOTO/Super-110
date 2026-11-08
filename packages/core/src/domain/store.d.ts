/**
 * Durable declarations for the two things Super-110 must not lose across a
 * restart: its tickets and the per-group wake policy overrides.
 *
 * Record schemas are zod (that is what `ctx.storageDomain` validates at the
 * durable boundary); plugin Config stays schemastery. Nothing else is stored
 * here on purpose — recall reads `ctx.sessionQuery`, big payloads go to
 * `ctx.spillStore`, compression is `ctx.compaction`, and pending questions
 * belong to `ctx.userQuestions`.
 *
 * @module @super110/core/domain/store
 */
import { z } from 'zod';
import { type GroupPolicy } from './model.ts';
/**
 * Tickets live one document per record: they are individually created, updated
 * and disposed, and a single-document layout would rewrite the whole board on
 * every heartbeat.
 */
export declare const TICKET_DOMAIN: {
    name: string;
    version: number;
    layout: "per-record";
    tables: {
        ticket: import("@deepseek-ai/dsh-storage-domain").DomainTableSpec<string, {
            id: string;
            revision: number;
            goal: string;
            status: "ended" | "open";
            priority: "urgent" | "normal" | "low";
            budget: {
                maxTurns: number;
                wallMs: number;
            };
            threads: {
                key: string;
                thread: {
                    source: string;
                    instance: string;
                    channel: string;
                    channelId: string;
                    channelName?: string | undefined;
                };
                contextOnly?: boolean | undefined;
            }[];
            originTriggerId: string;
            reports: {
                kind: "progress" | "ready" | "blocked" | "failed" | "dropped";
                text: string;
                at: number;
                questioned?: boolean | undefined;
            }[];
            heartbeatAt: number;
            createdAt: number;
            updatedAt: number;
            deadline?: number | undefined;
            workerSessionId?: string | undefined;
            assignment?: {
                status: "queued" | "running" | "suspended" | "ended";
                slot: boolean;
                startedAt?: number | undefined;
                endedAt?: number | undefined;
            } | undefined;
            plan?: string | undefined;
            ended?: {
                at: number;
                by: "person" | "worker" | "watchdog";
                reason: string;
            } | undefined;
        }>;
    };
};
/** Per-group runtime overrides; the config holds the seed values. */
export declare const GROUP_DOMAIN: {
    name: string;
    version: number;
    global: {
        schema: z.ZodRecord<z.ZodString, z.ZodObject<{
            adminOnly: z.ZodBoolean;
        }, z.core.$strip>>;
        initial: Record<string, GroupPolicy>;
    };
    tables: {};
};
export type TicketDomain = typeof TICKET_DOMAIN;
export type GroupDomain = typeof GROUP_DOMAIN;
//# sourceMappingURL=store.d.ts.map