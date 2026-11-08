/**
 * The four concepts Super-110 owns.
 *
 * Everything else this system needs already exists in DeepSeek Harness and is
 * referenced rather than re-modelled: a pending human question is a
 * `ctx.userQuestions` call, a worker is a subagent activation, a background
 * stretch of work is a `ctx.jobs` job, and long-term recall is
 * `ctx.sessionQuery`. What DSH has no concept of is the conversation the bot
 * lives in, so only these four are defined here.
 *
 * @module @super110/core/domain/model
 */
import { z } from 'zod';
/**
 * Where a message came from, and where a reply has to go back to.
 *
 * It carries the source kind and instance, not just the channel: a thread is
 * only addressable through the source that owns it, so routing a reply back
 * must not need a second lookup that could disagree with this one.
 */
export declare const threadRefSchema: z.ZodObject<{
    source: z.ZodString;
    instance: z.ZodString;
    channel: z.ZodString;
    channelId: z.ZodString;
    channelName: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type ThreadRef = z.infer<typeof threadRefSchema>;
/**
 * Stable identity of one thread, used as the ticket's subscription key.
 *
 * The source is part of the key: the same numeric id means different things in
 * a group and in a private chat, and two platforms can hand out the same id.
 */
export declare function threadKey(thread: ThreadRef): string;
/** One piece of non-text content carried by an inbound message. */
export declare const attachmentRefSchema: z.ZodObject<{
    kind: z.ZodEnum<{
        image: "image";
        file: "file";
        audio: "audio";
        video: "video";
    }>;
    path: z.ZodOptional<z.ZodString>;
    url: z.ZodOptional<z.ZodString>;
    name: z.ZodOptional<z.ZodString>;
    mediaType: z.ZodOptional<z.ZodString>;
    bytes: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;
/**
 * One normalized inbound event — the single shape every source produces.
 *
 * `id` is the idempotency key: the same trigger delivered twice must produce
 * one ticket, not two.
 */
export declare const triggerSchema: z.ZodObject<{
    id: z.ZodString;
    receivedAt: z.ZodNumber;
    thread: z.ZodObject<{
        source: z.ZodString;
        instance: z.ZodString;
        channel: z.ZodString;
        channelId: z.ZodString;
        channelName: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    sender: z.ZodObject<{
        id: z.ZodString;
        name: z.ZodString;
        roles: z.ZodOptional<z.ZodArray<z.ZodString>>;
    }, z.core.$strip>;
    text: z.ZodString;
    attachments: z.ZodArray<z.ZodObject<{
        kind: z.ZodEnum<{
            image: "image";
            file: "file";
            audio: "audio";
            video: "video";
        }>;
        path: z.ZodOptional<z.ZodString>;
        url: z.ZodOptional<z.ZodString>;
        name: z.ZodOptional<z.ZodString>;
        mediaType: z.ZodOptional<z.ZodString>;
        bytes: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>>;
    addressed: z.ZodBoolean;
    origin: z.ZodEnum<{
        person: "person";
        bot: "bot";
    }>;
}, z.core.$strip>;
export type Trigger = z.infer<typeof triggerSchema>;
export declare const reportKindSchema: z.ZodEnum<{
    progress: "progress";
    ready: "ready";
    blocked: "blocked";
    failed: "failed";
    dropped: "dropped";
}>;
export type ReportKind = z.infer<typeof reportKindSchema>;
/**
 * One account of progress from a worker. `questioned` is set only when the
 * worker actually asked through `ctx.userQuestions` — waiting for a person is
 * never inferred from prose.
 */
export declare const reportSchema: z.ZodObject<{
    kind: z.ZodEnum<{
        progress: "progress";
        ready: "ready";
        blocked: "blocked";
        failed: "failed";
        dropped: "dropped";
    }>;
    text: z.ZodString;
    at: z.ZodNumber;
    questioned: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip>;
export type Report = z.infer<typeof reportSchema>;
export declare const assignmentStatusSchema: z.ZodEnum<{
    queued: "queued";
    running: "running";
    suspended: "suspended";
    ended: "ended";
}>;
export type AssignmentStatus = z.infer<typeof assignmentStatusSchema>;
/**
 * The IM-side extension over one DSH subagent activation. A worker's authority
 * is a ticket's `goal`; this records only how far along that ticket is.
 */
export declare const ticketSchema: z.ZodObject<{
    id: z.ZodString;
    revision: z.ZodNumber;
    goal: z.ZodString;
    status: z.ZodEnum<{
        ended: "ended";
        open: "open";
    }>;
    priority: z.ZodEnum<{
        urgent: "urgent";
        normal: "normal";
        low: "low";
    }>;
    budget: z.ZodObject<{
        maxTurns: z.ZodNumber;
        wallMs: z.ZodNumber;
    }, z.core.$strip>;
    deadline: z.ZodOptional<z.ZodNumber>;
    threads: z.ZodArray<z.ZodObject<{
        key: z.ZodString;
        thread: z.ZodObject<{
            source: z.ZodString;
            instance: z.ZodString;
            channel: z.ZodString;
            channelId: z.ZodString;
            channelName: z.ZodOptional<z.ZodString>;
        }, z.core.$strip>;
        contextOnly: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>>;
    originTriggerId: z.ZodString;
    workerSessionId: z.ZodOptional<z.ZodString>;
    assignment: z.ZodOptional<z.ZodObject<{
        status: z.ZodEnum<{
            queued: "queued";
            running: "running";
            suspended: "suspended";
            ended: "ended";
        }>;
        startedAt: z.ZodOptional<z.ZodNumber>;
        endedAt: z.ZodOptional<z.ZodNumber>;
        slot: z.ZodBoolean;
    }, z.core.$strip>>;
    reports: z.ZodArray<z.ZodObject<{
        kind: z.ZodEnum<{
            progress: "progress";
            ready: "ready";
            blocked: "blocked";
            failed: "failed";
            dropped: "dropped";
        }>;
        text: z.ZodString;
        at: z.ZodNumber;
        questioned: z.ZodOptional<z.ZodBoolean>;
    }, z.core.$strip>>;
    plan: z.ZodOptional<z.ZodString>;
    heartbeatAt: z.ZodNumber;
    createdAt: z.ZodNumber;
    updatedAt: z.ZodNumber;
    ended: z.ZodOptional<z.ZodObject<{
        at: z.ZodNumber;
        by: z.ZodEnum<{
            person: "person";
            worker: "worker";
            watchdog: "watchdog";
        }>;
        reason: z.ZodString;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type Ticket = z.infer<typeof ticketSchema>;
/** A ticket before the store has assigned its revision and timestamps. */
export type NewTicket = Omit<Ticket, 'revision' | 'createdAt' | 'updatedAt' | 'heartbeatAt' | 'reports'> & Partial<Pick<Ticket, 'reports' | 'heartbeatAt'>>;
/** The source kind and instance a thread belongs to. */
export declare function threadOwner(thread: ThreadRef): string;
/** What a group may override at runtime; the config supplies the seed values. */
export declare const groupPolicySchema: z.ZodObject<{
    adminOnly: z.ZodBoolean;
}, z.core.$strip>;
export type GroupPolicy = z.infer<typeof groupPolicySchema>;
//# sourceMappingURL=model.d.ts.map