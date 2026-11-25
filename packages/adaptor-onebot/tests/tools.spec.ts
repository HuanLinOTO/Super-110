import { describe, expect, it } from 'vitest'
import { describeToolContract } from '@super110/core'
import type { GroupFileEntry, OneBotSource } from '../src/source.ts'
import { groupFilesTool } from '../src/tools.ts'

/** Just enough of a source for the tool: it never touches the socket. */
function stub(files: readonly GroupFileEntry[] | Error): OneBotSource {
  return {
    groupFiles: async () => {
      if (files instanceof Error) throw files
      return files
    },
  } as unknown as OneBotSource
}

const entry: GroupFileEntry = {
  id: '/aa11',
  name: '周报.pdf',
  bytes: 2048,
  uploadedAt: new Date(2023, 10, 15, 12).getTime(),
  uploaderName: '多玩幻灵qwq',
  downloads: 3,
}

describeToolContract({ describe, it }, {
  label: 'super110_group_files',
  tool: groupFilesTool({ source: () => stub([]) }),
})

describe('super110_group_files', () => {
  it('lists what the group keeps, with a size a person can read', async () => {
    const tool = groupFilesTool({ source: () => stub([entry]) })
    const result = (await tool.execute({ group_id: '747348481' })) as Record<string, unknown>
    expect(result['ok']).toBe(true)
    expect(result['total']).toBe(1)
    expect(result['files']).toEqual([
      { id: '/aa11', name: '周报.pdf', size: '2.0 KB', uploaded_at: '2023-11-15', uploader: '多玩幻灵qwq', downloads: 3 },
    ])
  })

  it('says the group is empty instead of looking like a failed read', async () => {
    const tool = groupFilesTool({ source: () => stub([]) })
    const result = (await tool.execute({ group_id: '747348481' })) as Record<string, unknown>
    expect(result['ok']).toBe(true)
    expect(result['total']).toBe(0)
    expect(result['note']).toBe('这个群的群文件是空的。')
  })

  it('reports the total separately from the page it returns', async () => {
    const many = Array.from({ length: 70 }, (_unused, index) => ({ ...entry, id: '/f' + String(index), name: 'f' + String(index) }))
    const tool = groupFilesTool({ source: () => stub(many) })
    const result = (await tool.execute({ group_id: '747348481', count: 5 })) as Record<string, unknown>
    expect(result['total']).toBe(70)
    expect(result['count']).toBe(5)
    expect((result['files'] as unknown[]).length).toBe(5)
  })

  it('refuses a group id that is not a number before asking the platform', async () => {
    const tool = groupFilesTool({ source: () => stub([entry]) })
    const result = (await tool.execute({ group_id: 'sharepoint' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('bad-group')
  })

  it('says the adapter is down rather than pretending the group is empty', async () => {
    const tool = groupFilesTool({ source: () => undefined })
    const result = (await tool.execute({ group_id: '747348481' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('offline')
  })

  it('passes a platform refusal through instead of swallowing it', async () => {
    const tool = groupFilesTool({ source: () => stub(new Error('onebot: get_group_root_files failed (1404): forbidden')) })
    const result = (await tool.execute({ group_id: '747348481' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('unreadable')
    expect(String(result['message'])).toMatch(/1404/)
  })
})
