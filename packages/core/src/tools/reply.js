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
import { defineTool } from '@deepseek-ai/dsh-tools';
export function replyTool(options) {
    return defineTool({
        name: 'super110_reply',
        description: '把话发给用户。这是唯一的发送出口：你自己输出的正文不会发给任何人。用它发阶段性跟进（kind=progress，短句，让用户知道还在动）和每轮结束前的一句话结论（kind=conclusion）。长内容先用 md2img 渲染成图片，再把图片路径放进 attachments。',
        parameters: {
            text: { type: 'string', description: '要说的话。一句话，结论不超过30字，不能换行。' },
            kind: {
                type: 'string',
                enum: ['progress', 'conclusion'],
                description: 'progress=阶段性跟进（即时发出）；conclusion=这一轮的结论（即时发出，每轮一条）。',
            },
            attachments: {
                type: 'array',
                items: { type: 'string' },
                description: '要一并发出的图片或文件的本机绝对路径，按顺序。',
            },
            to: {
                type: 'string',
                description: '可选。要发到哪个会话：channel_id 或 channel:channel_id。省略则发回最近说话的地方。',
            },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args) {
            const thread = args.to === undefined ? options.currentThread() : (options.resolveThread(args.to) ?? undefined);
            if (!thread) {
                return { ok: false, reason: 'no-thread', message: '没有可发送的会话：请用 to 指定 channel:channel_id。' };
            }
            const kind = (args.kind ?? 'conclusion');
            const result = await options.orchestrator.send({
                thread,
                kind,
                ...(args.text === undefined ? {} : { text: args.text }),
                ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
            });
            if (!result.ok)
                return { ok: false, reason: result.rejection.kind, message: result.message };
            return {
                ok: true,
                kind,
                channel: thread.channel,
                channel_id: thread.channelId,
                ...(result.receipt.messageId === undefined ? {} : { message_id: result.receipt.messageId }),
            };
        },
    });
}
//# sourceMappingURL=reply.js.map