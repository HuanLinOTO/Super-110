import { defineTool } from '@deepseek-ai/dsh-tools'

export function askPersonTool(ask: (ticketId: string, question: string) => Promise<{ ok: boolean; message?: string }>) {
  return defineTool({
    name: 'super110_ask_person',
    description: '把一张等待澄清的 Worker 票据放进用户的 Needs you。只有需要用户本人决定或提供信息、你无法代答时才用。写清要决定什么，不要把普通进度或可自行处理的选择发给用户。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '正在等待澄清的票据号' },
      question: { type: 'string', required: true, description: '用用户的语言写出需要回答的问题' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: ({ ticket_id, question }) => ask(ticket_id.trim(), question.trim()),
  })
}
