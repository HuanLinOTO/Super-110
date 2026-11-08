/**
 * The one place a reply becomes a message.
 *
 * Super has exactly one outbound tool, so the shape of what leaves this system
 * is decided here rather than by whatever the model happens to write:
 *
 * - a **progress** line is short and goes out immediately — a person reading a
 *   chat needs to know the work is moving, and waiting is the thing that makes
 *   a bot feel broken;
 * - a **conclusion** is one line, also immediate. The merged-forward "process
 *   card" the old bot sent is gone: it cost a message per step and read as
 *   machine narration. Long content goes out as one rendered picture instead.
 *
 * Turn-level de-duplication is deliberately absent: the tool layer cannot see a
 * turn id, and inventing one from timing would be worse than trusting the
 * prompt to ask for one conclusion.
 *
 * @module @super110/core/outbound/reply
 */
import type { ThreadRef } from '../domain/model.ts';
import type { DeliverReceipt } from '../source/contract.ts';
import type { SourceRouter } from './router.ts';
/** Which of the two replies this is. */
export type ReplyKind = 'progress' | 'conclusion';
export interface ReplyPolicy {
    /** Hard ceiling on either kind of reply. */
    readonly replyMaxChars: number;
    /** Body text beyond this must be rendered to a picture first. */
    readonly longDocMinChars: number;
}
export interface ReplyInput {
    readonly thread: ThreadRef;
    readonly kind: ReplyKind;
    readonly text?: string;
    readonly attachments?: readonly string[];
}
/** Why a reply was refused before it could reach anyone. */
export type ReplyRejection = {
    readonly kind: 'empty';
} | {
    readonly kind: 'too-long';
    readonly chars: number;
    readonly limit: number;
} | {
    readonly kind: 'needs-picture';
    readonly chars: number;
    readonly threshold: number;
};
export type ReplyResult = {
    readonly ok: true;
    readonly receipt: DeliverReceipt;
} | {
    readonly ok: false;
    readonly rejection: ReplyRejection;
    readonly message: string;
};
export declare class ReplyOrchestrator {
    private readonly router;
    private readonly policy;
    constructor(router: SourceRouter, policy: ReplyPolicy);
    /**
     * Judge one reply without sending it. Exposed so a tool result can explain a
     * refusal to the model instead of the model guessing why nothing appeared.
     *
     * @param input - the reply as the model asked for it.
     * @returns a rejection, or `undefined` when it may go out.
     */
    inspect(input: ReplyInput): ReplyRejection | undefined;
    /** Human-readable account of a rejection, phrased so the model can act on it. */
    explain(rejection: ReplyRejection): string;
    /**
     * Send one reply.
     *
     * @param input - the reply.
     * @returns the receipt, or a rejection the caller reports back to the model.
     */
    send(input: ReplyInput): Promise<ReplyResult>;
}
//# sourceMappingURL=reply.d.ts.map