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
export class ReplyOrchestrator {
    router;
    policy;
    constructor(router, policy) {
        this.router = router;
        this.policy = policy;
    }
    /**
     * Judge one reply without sending it. Exposed so a tool result can explain a
     * refusal to the model instead of the model guessing why nothing appeared.
     *
     * @param input - the reply as the model asked for it.
     * @returns a rejection, or `undefined` when it may go out.
     */
    inspect(input) {
        const text = (input.text ?? '').trim();
        const hasAttachments = (input.attachments?.length ?? 0) > 0;
        if (text === '' && !hasAttachments)
            return { kind: 'empty' };
        if (text !== '') {
            const chars = [...text].length;
            // A body this long is not a sentence anyone reads in a chat window; it is
            // the retired wall-of-text that the process card used to absorb, and the
            // only replacement is one rendered picture.
            if (!hasAttachments && chars > this.policy.longDocMinChars) {
                return { kind: 'needs-picture', chars, threshold: this.policy.longDocMinChars };
            }
            // Anything over the ceiling is either shortened or turned into a picture.
            if (chars > this.policy.replyMaxChars) {
                return { kind: 'too-long', chars, limit: this.policy.replyMaxChars };
            }
            // A conclusion that wraps reads as a report, and the point of the ceiling
            // is that it does not wrap.
            if (text.includes('\n')) {
                return { kind: 'too-long', chars, limit: this.policy.replyMaxChars };
            }
        }
        return undefined;
    }
    /** Human-readable account of a rejection, phrased so the model can act on it. */
    explain(rejection) {
        switch (rejection.kind) {
            case 'empty':
                return '空回复：text 为空时必须至少带一个 attachments。';
            case 'too-long':
                return `太长了：${rejection.chars} 字，单条上限 ${rejection.limit} 字且不能换行。缩成一句话，或改用 md2img 出图。`;
            case 'needs-picture':
                return `正文 ${rejection.chars} 字超过 ${rejection.threshold} 字的阈值：先用 md2img 渲染成图片，再把图片路径放进 attachments 发出来。`;
        }
    }
    /**
     * Send one reply.
     *
     * @param input - the reply.
     * @returns the receipt, or a rejection the caller reports back to the model.
     */
    async send(input) {
        const rejection = this.inspect(input);
        if (rejection)
            return { ok: false, rejection, message: this.explain(rejection) };
        const text = (input.text ?? '').trim();
        const message = {
            ...(text === '' ? {} : { text }),
            ...(input.attachments === undefined || input.attachments.length === 0
                ? {}
                : { attachments: [...input.attachments] }),
        };
        const receipt = await this.router.deliver(input.thread, message);
        return { ok: true, receipt };
    }
}
//# sourceMappingURL=reply.js.map