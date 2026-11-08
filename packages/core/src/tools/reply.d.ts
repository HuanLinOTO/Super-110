/**
 * `super110_reply` — the only way Super speaks.
 *
 * Assistant text is never delivered on its own. The old bot learned why the
 * hard way: output nobody controls, in whatever shape the model felt like, at
 * whatever length, arrives as either a wall of text or a fragment. One tool
 * with a validated shape makes the outbound surface a property of this codebase
 * instead of a property of the prompt.
 *
 * @module @super110/core/tools/reply
 */
import type { ThreadRef } from '../domain/model.ts';
import type { ReplyOrchestrator } from '../outbound/reply.ts';
export interface ReplyToolOptions {
    readonly orchestrator: ReplyOrchestrator;
    /** The thread the last wake came from — where a reply goes when none is named. */
    readonly currentThread: () => ThreadRef | undefined;
    /** Resolve an explicit `to` hint to a thread this session has seen. */
    readonly resolveThread: (hint: string) => ThreadRef | undefined;
}
export declare function replyTool(options: ReplyToolOptions): import("@deepseek-ai/dsh-tools").ToolDefinition;
//# sourceMappingURL=reply.d.ts.map