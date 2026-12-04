import { defineTool } from '@deepseek-ai/dsh-tools'

export type AskPerson = (ticketId: string, question: string, options: readonly string[]) => Promise<{ ok: boolean; message?: string }>

export function askPersonTool(ask: AskPerson) {
  return defineTool({
    name: 'super110_ask_person',
    description: '把一张等待澄清的 Worker 票据放进用户的 Needs you。只有需要用户本人决定或提供信息、你无法代答时才用。写清要决定什么，不要把普通进度或可自行处理的选择发给用户。答案是有限几种时，用 options 列出备选，用户点选即可回答，也仍可自由作答。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '正在等待澄清的票据号' },
      question: { type: 'string', required: true, description: '用用户的语言写出需要回答的问题' },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: '可选。最多 6 个互不相同的备选回答，每项一句话、不超过 200 字节；用户点选后原文作为回答返回。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: ({ ticket_id, question, options }) =>
      ask(ticket_id.trim(), question.trim(), (options ?? []).map((option) => option.trim())),
  })
}
