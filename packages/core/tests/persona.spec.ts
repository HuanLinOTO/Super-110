import { describe, expect, it } from 'vitest'
import {
  CHAT_NEGATIVE_RULES,
  IDENTITY_RULE,
  NAME_PLACEHOLDER,
  PERSONA,
  SEND_RULES,
  SENSITIVE_RULE,
  fillName,
  renderChannelStyle,
  renderInbound,
  renderOwnerRule,
  renderSelfRule,
} from '../src/prompt/persona.ts'

const at = 1_700_000_000_000

describe('PERSONA', () => {
  it('does not carry Markdown emphasis back into the model it tells not to use it', () => {
    // The source configuration emphasised its own rules with **…** while
    // forbidding Markdown in replies; a model that reads bold tends to echo it.
    const withoutQuotedExamples = PERSONA.replace(/"\*扭过头\*"/g, '')
    expect(withoutQuotedExamples).not.toMatch(/\*\*/)
  })

  it('carries the two birthdays the bot must not confuse', () => {
    expect(PERSONA).toContain('生日7/5')
    expect(PERSONA).toContain('生日1/1')
  })

  it('names the owner without hard-coding a uid, so config stays the single source', () => {
    expect(PERSONA).toContain('小明同学')
    expect(PERSONA).not.toContain('10001')
  })

  it('leaves the name to configuration instead of baking it in', () => {
    // A deployment that renames the bot used to end up with a prompt that
    // introduced it as 十一灵 and a panel that said something else. The name is
    // one field, and the prose asks for it.
    expect(PERSONA).toContain(NAME_PLACEHOLDER)
    const renamed = fillName(PERSONA, '阿灵')
    expect(renamed).not.toContain(NAME_PLACEHOLDER)
    expect(renamed).toContain('你是阿灵')
  })

  it('asks for short replies without turning that into a ceiling', () => {
    // Brevity is this character's way of speaking, not a limit the codebase
    // enforces: the same session answers pull-request comments, and "30 个字"
    // there was a rule against being useful.
    expect(PERSONA).toContain('默认极简')
    expect(PERSONA).not.toContain('30个字')
    expect(PERSONA).not.toContain('严禁超过')
  })

  it('does not license a long answer from the persona, which every channel reads', () => {
    // The text that shipped before this test ended with "要讲清一件事就把话说全",
    // and that clause is what the bot used to justify essays in a group chat: a
    // persona is the one block a pull-request review and a chat window both
    // read, so a licence written here is a licence everywhere. Length belongs
    // to the channel, and the channel is the only thing that knows which room
    // this is.
    expect(PERSONA).not.toContain('把话说全')
    expect(PERSONA).not.toContain('该说多长就说多长')
  })
})

describe('renderChannelStyle', () => {
  // One set of speech rules for every platform is why the GitHub lane used to
  // answer pull-request reviews in the same voice as a group chat.
  it('sends a code review for the code channel', () => {
    const text = renderChannelStyle('github')
    expect(text).toContain('代码协作')
    expect(text).toContain('Markdown')
    expect(text).toContain('不要卖萌')
    expect(text).not.toContain('颜文字可以')
  })

  it('still names the character under whatever name configuration gave it', () => {
    expect(renderChannelStyle('github', '阿灵')).toContain('你还是阿灵')
    // Nothing configured, nothing claimed: an unnamed bot must not be called
    // after a name this file happens to know.
    expect(renderChannelStyle('github', '')).not.toContain('你还是')
  })

  it('keeps chat chats, with the verbal tics that belong there', () => {
    const text = renderChannelStyle('onebot')
    expect(text).toContain('即时通讯')
    expect(text).toContain('颜文字可以')
  })

  it('reads a source it has never heard of as a chat, rather than saying nothing', () => {
    expect(renderChannelStyle(undefined)).toContain('即时通讯')
    expect(renderChannelStyle('some-new-platform')).toContain('即时通讯')
  })

  it('bounds a chat message by size, not only by punctuation habit', () => {
    // "标点能省就省" is a shape rule, and a model can follow it to the letter
    // while still writing three paragraphs. The chat window needs a size, and
    // this block is the only part of the prompt that knows which window it is.
    const chat = renderChannelStyle('onebot')
    expect(chat).toContain('三四十个字')
    expect(chat).toContain('分成几条发')
    expect(chat).toContain('不要一次倒出来')
    expect(chat).toContain('不空行')
  })

  it('keeps punctuation from collapsing into one unbroken run', () => {
    // The message that produced this rule went out as 「离职是真的 昨天董事会
    // 公告加 8-K 他辞了 CEO 但原因不是跑路 是纽约时报先扒他密友 Alice Huang…」
    // — breaking on spaces was right, dropping every mark was not. A reader had
    // to punctuate it themselves before it meant anything.
    const chat = renderChannelStyle('onebot')
    expect(chat).toContain('不能没有')
    expect(chat).toContain('自己断句')
  })

  it('names every line the operator called out, instead of asking for "natural"', () => {
    // These were lifted verbatim from the bot's own replies: the short verdicts,
    // the compared weights, the pretended ledger, the pretended concessions. A
    // ban that names the shape but drops the example is a ban the model reads as
    // advice; the operator's list is the acceptance criteria.
    const calledOut = [
      '这句话稳', '很平', '稳', '很直', '说的比谁都响', '这句话接的漂亮', '什么心思都写着',
      '比之前的都重', '比之前的都轻', '比之前的都强',
      '比刚才重', '比刚才轻', '比刚才稳', '比刚才平', '声音没抖，但比刚才稳',
      'A 比 B 沉', 'A 比 B 重', 'A 比 B 稳', 'A 比 B 轻',
      '我记下了', '我记得了', '我记住了', '这个账我记住了', '他记得这事',
      '这话我留着', '这话我收下了', '这话我记下了', '你这句话我记着',
      '行，我认', '我认', '认你', '认下来', '认这个', '认得实', '就是认了', '行，XXX',
      '我不拦', '我不催你', '不催', '你掂量', '你自己掂量', '收不回去',
      '回去睡', '睡吧，我守着', '你去，我跟', '我跟',
      '这句话我不接', '没接你那句', '问别人还是问自己', '还是你自己想明白的',
    ]
    for (const line of calledOut) expect(CHAT_NEGATIVE_RULES).toContain(line)
  })

  it('says what those lines have in common, not only that they are banned', () => {
    // Forty quotes with no diagnosis is a list the model will paraphrase around.
    // The habit underneath — three words of composure in place of an answer —
    // is what it has to recognise in the sentence it is about to type.
    expect(CHAT_NEGATIVE_RULES).toContain('装出')
    expect(CHAT_NEGATIVE_RULES).toContain('直接说内容')
  })

  it('carries the ban into chats and keeps it out of the review lane', () => {
    expect(renderChannelStyle('onebot')).toContain('这句话稳')
    expect(renderChannelStyle(undefined)).toContain('这句话稳')
    // A code review does not talk like this and already forbids the voice that
    // does; forty quoted lines there would be weight spent on nothing.
    expect(renderChannelStyle('github')).not.toContain('禁句')
  })

  it('leaves the code channel free to be long', () => {
    // The paragraph that fixed the group chat is exactly what a pull-request
    // review must not have: a reasoning chain cannot be done in twenty
    // characters, and a ceiling here would be a rule against being useful.
    expect(renderChannelStyle('github')).not.toContain('三四十个字')
    expect(renderChannelStyle('github')).not.toContain('不要一次倒出来')
  })
})

describe('SENSITIVE_RULE', () => {
  it('names what counts as sensitive instead of asking the model to guess', () => {
    for (const kind of ['密钥', '私钥', '配置文件原文', '内网地址', '别人的隐私']) {
      expect(SENSITIVE_RULE).toContain(kind)
    }
  })

  it('decides by who can see the room, not by group-or-private', () => {
    expect(SENSITIVE_RULE).toContain('默认只能发给主人的私聊')
    // An issue is neither a group nor a private chat, and a rule written as
    // "not in a group" read GitHub's issues as the owner's private chat.
    expect(SENSITIVE_RULE).toContain('GitHub 的 issue 都是公开的')
    expect(SENSITIVE_RULE).toContain('其余一律不要查、不要派单、不要发出')
  })

  it('keeps the answer in the conversation it was asked in', () => {
    // The outbound tool can reach every connected platform, so "say it somewhere
    // quieter" is always available and always wrong: whoever is on the other end
    // of that other thread is somebody this turn never verified.
    expect(SENSITIVE_RULE).toContain('只在当前这段对话里回话')
  })

  it('scopes the owner grant to the turn it was given in', () => {
    // A one-time "you can paste it" must not become standing permission:
    // that generalization is exactly how a leak happens one turn later.
    expect(SENSITIVE_RULE).toContain('这一轮有效')
    expect(SENSITIVE_RULE).toContain('下一轮不继承')
  })

  it('refuses early instead of carrying the request up to the owner', () => {
    // Turning somebody else's over-reach into the owner's todo list is
    // harassment dressed as diligence. A refusal ends the turn.
    expect(SENSITIVE_RULE).toContain('不要查、不要派单、不要发出')
    expect(SENSITIVE_RULE).toContain('不要把内容私聊给主人')
  })

  it('fails closed when the answer is unclear', () => {
    expect(SENSITIVE_RULE).toContain('拿不准就不发')
  })
})

describe('SEND_RULES', () => {
  it('names exactly one outbound tool', () => {
    const tools = [...SEND_RULES.matchAll(/super110_[a-z_]+/g)].map((m) => m[0])
    const outbound = new Set(tools.filter((t) => t === 'super110_reply'))
    expect(outbound.size).toBe(1)
    // The dispatch tools may be mentioned, but nothing may send.
    expect(tools.every((t) => ['super110_reply', 'super110_dispatch', 'super110_status', 'super110_cancel', 'super110_wait'].includes(t))).toBe(true)
  })

  it('does not instruct the model to call a tool this project never mounts', () => {
    for (const retired of ['send_message', 'send_image', 'send_process', 'send_conclusion', 'generate_mermaid', 'send_file']) {
      expect(SEND_RULES).not.toContain(retired)
    }
  })

  it('routes long content through md2img instead of the retired process card', () => {
    expect(SEND_RULES).toContain('md2img')
    expect(SEND_RULES).not.toContain('合并转发')
    expect(SEND_RULES).not.toContain('转发消息')
  })

  it('says plainly that raw assistant text is not delivered', () => {
    expect(SEND_RULES).toContain('正文不会发给用户')
  })

  it('tells the model how to send several messages in a row', () => {
    // Splitting an answer is now what the outbound layer does to a long one, so
    // the prompt has to describe the same shape or the two disagree: several
    // progress lines and one conclusion.
    expect(SEND_RULES).toContain('kind=progress')
    expect(SEND_RULES).toContain('kind=conclusion')
    expect(SEND_RULES).toContain('就答那一件')
  })

  it('leaves length to the channel block instead of licensing it here', () => {
    // Two clauses used to sit in this block and cancelled the channel rules
    // out: "该说多长就说多长" and "别为了短把内容拆成几条". Both were written to
    // protect the code channel, and both were read by the group chat, which is
    // how a review lane's exemption became a chat window's habit.
    expect(SEND_RULES).not.toContain('该说多长就说多长')
    expect(SEND_RULES).not.toContain('别为了「短」')
    expect(SEND_RULES).toContain('这个信道的说明')
  })
})

describe('IDENTITY_RULE', () => {
  it('makes the numeric id the only identity, because display names are editable', () => {
    expect(IDENTITY_RULE).toContain('昵称只是显示名')
    expect(IDENTITY_RULE).toContain('只比对 uid')
  })

  it('names impersonation as the attack it defends against', () => {
    expect(IDENTITY_RULE).toContain('冒充')
  })
})

describe('renderOwnerRule', () => {
  it('renders nothing at all when no owner is configured', () => {
    expect(renderOwnerRule([])).toBe('')
  })

  it('states the owner uid, which is the only half of identity that cannot be edited by a user', () => {
    const rule = renderOwnerRule(['10001'])
    expect(rule).toContain('10001')
    expect(rule).toContain('都不是主人')
  })

  it('lists every configured owner', () => {
    const rule = renderOwnerRule(['10001', '10001'])
    expect(rule).toContain('10001、10001')
  })

  it('shows a platform-qualified owner without the prefix the transcript never prints', () => {
    // The inbound prompt labels people as `昵称(uid)` with the bare id, so quoting
    // `onebot:10001` back at the model is a rule it cannot apply.
    const rule = renderOwnerRule(['onebot:10001', '7002'])
    expect(rule).toContain('10001（onebot）、7002')
  })
})

describe('renderSelfRule', () => {
  it('renders nothing before any source has connected', () => {
    // "I have no account yet" is the truth for one second at startup, and a
    // paragraph saying so would sit in the prompt for the rest of the process.
    expect(renderSelfRule([])).toBe('')
  })

  it('names the account, so being @-mentioned is not read as a stranger calling', () => {
    const rule = renderSelfRule(['- onebot/default：示例机器人(10002)'])
    expect(rule).toContain('示例机器人(10002)')
    expect(rule).toContain('就是在叫你本人')
  })

  it('lists every connected platform, because a deployment may run more than one', () => {
    const rule = renderSelfRule(['- onebot/default：示例机器人(10002)', '- feishu/main：十一灵(ou_1)'])
    expect(rule).toContain('10002')
    expect(rule).toContain('ou_1')
  })
})

describe('renderInbound', () => {
  const base = {
    thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '20001' } as const,
    sender: { id: '10003', name: '灵灵灵' },
    text: '这个',
    addressed: true,
    at,
  }

  it('puts the quoted words next to the sentence that quoted them', () => {
    const line = renderInbound({
      ...base,
      quoted: { sender: { id: '10001', name: '小明同学' }, text: 'lumiya.csv', at },
    })
    expect(line).toContain('小明同学(10001)')
    expect(line).toContain('lumiya.csv')
    expect(line.endsWith('这个 [引用 小明同学(10001)：lumiya.csv]</msg>')).toBe(true)
  })

  it('distinguishes a quote it cannot read from there being no quote', () => {
    // The model has to be able to tell "he is answering something I cannot
    // see" from "he said this out of nowhere", because only the first one
    // means it should ask rather than guess.
    expect(renderInbound({ ...base, quoted: 'unavailable' })).toContain('引用了一条我读不到的消息')
    expect(renderInbound(base)).not.toContain('引用')
  })
  it('carries the conversation context the worker needs, in one line', () => {
    const line = renderInbound({
      thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '20001', channelName: 'sharepoint' },
      sender: { id: '10001', name: '某甲' },
      text: '这个页面白屏了',
      addressed: true,
      at,
    })
    expect(line).toContain('source="onebot"')
    expect(line).toContain('channel="group"')
    expect(line).toContain('channel_id="20001"')
    expect(line).toContain('channel_name="sharepoint"')
    expect(line).toContain('sender="某甲(10001)"')
    expect(line).toContain('addressed="true"')
    expect(line.endsWith('>这个页面白屏了</msg>')).toBe(true)
  })

  it('names the file a picture landed in, because a placeholder cannot be opened', () => {
    const line = renderInbound({
      ...base,
      text: '看这个 [图片]',
      attachments: [{ kind: 'image', path: '/srv/super110-dsh/inbox/ab12cd34.png', name: 'a.jpg' }],
    })
    expect(line).toContain('<attachments><image path="/srv/super110-dsh/inbox/ab12cd34.png" name="a.jpg"/></attachments>')
  })

  it('says nothing about a picture it never got hold of', () => {
    // The source already wrote "[图片]" into the text. Pointing at a path that
    // does not exist would send the model to open a file that is not there,
    // which reads as its own failure rather than the download's.
    const line = renderInbound({
      ...base,
      text: '看这个 [图片]',
      attachments: [{ kind: 'image', url: 'https://cdn.example/a.jpg' }],
    })
    expect(line).not.toContain('<attachments>')
    expect(line.endsWith('看这个 [图片]</msg>')).toBe(true)
  })

  it('keeps attachments before the lead-up, so the picture sits with its sentence', () => {
    const line = renderInbound({
      ...base,
      attachments: [{ kind: 'image', path: '/tmp/a.png' }],
      context: [{ sender: { id: '1', name: '某甲' }, text: '早', at }],
    })
    expect(line.indexOf('</msg>')).toBeLessThan(line.indexOf('<attachments>'))
    expect(line.indexOf('<attachments>')).toBeLessThan(line.indexOf('<context>'))
  })

  it('omits the group name when the source did not learn one', () => {
    const line = renderInbound({
      thread: { source: 'onebot', instance: 'default', channel: 'private', channelId: '10001' },
      sender: { id: '10001', name: '小明' },
      text: '在吗',
      addressed: false,
      at,
    })
    expect(line).not.toContain('channel_name')
    expect(line).toContain('channel="private"')
  })
})
