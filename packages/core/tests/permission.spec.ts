import { describe, expect, it } from 'vitest'
import {
  CAPABILITIES,
  DEFAULT_POLICY,
  ROLE_RANK,
  check,
  isRole,
  resolveRole,
  type Capability,
  type FencePolicy,
  type FenceThread,
  type Role,
  type Subject,
} from '../src/permission/index.ts'

const group: FenceThread = { channel: 'group', channelId: '747348481' }
const otherGroup: FenceThread = { channel: 'group', channelId: '1228168' }
const privateChat: FenceThread = { channel: 'private', channelId: '747348481' }

const policy: FencePolicy = { owners: ['9001'], admins: ['8001'] }

/** One subject per rank, built the way a platform would report them. */
function subjectOf(role: Role): Subject {
  switch (role) {
    case 'guest':
      return { id: '' }
    case 'member':
      return { id: '10001', roles: ['vip'] }
    case 'admin':
      return { id: '10002', roles: ['admin'] }
    case 'owner':
      return { id: '10003', roles: ['owner'] }
  }
}

const ROLES: readonly Role[] = ['guest', 'member', 'admin', 'owner']

/**
 * The bars the contract promises, written out by hand. If DEFAULT_POLICY drifts,
 * this table disagrees with it and the matrix below turns red.
 */
const EXPECTED_BARS: Record<Capability, Role> = {
  'chat.wake': 'member',
  'ticket.dispatch': 'member',
  'ticket.control': 'admin',
  'panel.settings': 'owner',
  'panel.board.write': 'admin',
}

describe('the vocabulary', () => {
  it('ranks the four roles in the order the contract fixes', () => {
    expect(ROLE_RANK).toEqual({ guest: 0, member: 1, admin: 2, owner: 3 })
  })

  it('keeps the ranks strictly increasing, so "at least" is one comparison', () => {
    const ranks = ROLES.map((role) => ROLE_RANK[role])
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
    expect(new Set(ranks).size).toBe(ranks.length)
  })

  it('knows exactly the five capabilities and gives each a default bar', () => {
    expect([...CAPABILITIES].sort()).toEqual([
      'chat.wake',
      'panel.board.write',
      'panel.settings',
      'ticket.control',
      'ticket.dispatch',
    ])
    expect(DEFAULT_POLICY).toEqual(EXPECTED_BARS)
  })

  it('narrows only real role names — inherited object keys are not roles', () => {
    expect(isRole('guest')).toBe(true)
    expect(isRole('member')).toBe(true)
    expect(isRole('admin')).toBe(true)
    expect(isRole('owner')).toBe(true)
    expect(isRole('')).toBe(false)
    expect(isRole('Guest')).toBe(false)
    expect(isRole('root')).toBe(false)
    expect(isRole(' admin')).toBe(false)
    expect(isRole('toString')).toBe(false)
    expect(isRole('__proto__')).toBe(false)
  })
})

describe('resolveRole', () => {
  it('calls a listed owner an owner', () => {
    expect(resolveRole({ id: '9001' }, policy)).toBe('owner')
  })

  it('calls a subject whose platform roles say owner an owner', () => {
    expect(resolveRole({ id: '10003', roles: ['owner'] }, {})).toBe('owner')
  })

  it('calls a listed admin an admin', () => {
    expect(resolveRole({ id: '8001' }, policy)).toBe('admin')
  })

  it('calls a subject whose platform roles say admin an admin', () => {
    expect(resolveRole({ id: '10002', roles: ['admin'] }, {})).toBe('admin')
  })

  it('never demotes an owner to admin when the platform also labels them admin', () => {
    expect(resolveRole({ id: '9001', roles: ['admin'] }, policy)).toBe('owner')
    expect(resolveRole({ id: '10003', roles: ['admin', 'owner'] }, {})).toBe('owner')
  })

  it('treats a stranger in a group as a member — speaking somewhere is standing enough to talk', () => {
    expect(resolveRole({ id: '10001' }, {})).toBe('member')
  })

  it('ignores platform role labels it does not know', () => {
    expect(resolveRole({ id: '10001', roles: ['vip', 'moderator', 'Owner'] }, policy)).toBe('member')
  })

  it('treats an empty id as a guest, even when roles arrive with it', () => {
    expect(resolveRole({ id: '' }, policy)).toBe('guest')
    expect(resolveRole({ id: '', roles: ['owner'] }, policy)).toBe('guest')
    expect(resolveRole({ id: '   ' }, policy)).toBe('guest')
  })

  it('does not consult the thread: a room raises the bar, it does not re-rank anyone', () => {
    const restricted: FencePolicy = { ...policy, adminOnlyGroups: ['747348481'] }
    expect(resolveRole({ id: '10001' }, restricted, group)).toBe('member')
    expect(resolveRole({ id: '10002', roles: ['admin'] }, restricted, group)).toBe('admin')
    expect(resolveRole({ id: '10001' }, restricted, otherGroup)).toBe(resolveRole({ id: '10001' }, restricted, group))
  })
})

describe('capability × role matrix', () => {
  for (const capability of CAPABILITIES) {
    for (const role of ROLES) {
      const required = EXPECTED_BARS[capability]
      const allowed = ROLE_RANK[role] >= ROLE_RANK[required]
      it(`${capability} for a ${role} is ${allowed ? 'allowed' : 'denied'}`, () => {
        expect(check(capability, subjectOf(role), policy)).toEqual({
          allowed,
          role,
          capability,
          required,
          reason: allowed ? 'ok' : 'role-too-low',
        })
      })
    }
  }
})

describe('adminOnlyGroups', () => {
  const restricted: FencePolicy = { ...policy, adminOnlyGroups: ['747348481'] }

  it('lets a member wake the bot in an ordinary group', () => {
    expect(check('chat.wake', subjectOf('member'), restricted, otherGroup)).toEqual({
      allowed: true,
      role: 'member',
      capability: 'chat.wake',
      required: 'member',
      reason: 'ok',
    })
  })

  it('raises chat.wake to admin inside a restricted group', () => {
    expect(check('chat.wake', subjectOf('member'), restricted, group)).toEqual({
      allowed: false,
      role: 'member',
      capability: 'chat.wake',
      required: 'admin',
      reason: 'role-too-low',
    })
  })

  it('lets an admin and an owner wake the bot there', () => {
    expect(check('chat.wake', subjectOf('admin'), restricted, group).allowed).toBe(true)
    expect(check('chat.wake', subjectOf('owner'), restricted, group).allowed).toBe(true)
  })

  it('keys the restriction to the platform and instance a full address names', () => {
    const scoped: FencePolicy = { ...policy, adminOnlyGroups: ['onebot:default:group:747348481'] }
    const here: FenceThread = { channel: 'group', channelId: '747348481', source: 'onebot', instance: 'default' }
    const telegram: FenceThread = { ...here, source: 'telegram' }
    expect(check('chat.wake', subjectOf('member'), scoped, here).required).toBe('admin')
    expect(check('chat.wake', subjectOf('member'), scoped, telegram).required).toBe('member')
    expect(check('chat.wake', subjectOf('member'), scoped, { ...here, instance: 'work' }).required).toBe('member')
  })

  it('raises the bar only for chat.wake, not for the other capabilities', () => {
    expect(check('ticket.dispatch', subjectOf('member'), restricted, group)).toEqual({
      allowed: true,
      role: 'member',
      capability: 'ticket.dispatch',
      required: 'member',
      reason: 'ok',
    })
    expect(check('ticket.control', subjectOf('member'), restricted, group).required).toBe('admin')
    expect(check('panel.settings', subjectOf('admin'), restricted, group).required).toBe('owner')
  })

  it('does not follow the channel id into private chats', () => {
    expect(check('chat.wake', subjectOf('member'), restricted, privateChat).required).toBe('member')
  })

  it('does nothing when no thread is supplied', () => {
    expect(check('chat.wake', subjectOf('member'), restricted).required).toBe('member')
  })

  it('does nothing when the list is empty', () => {
    expect(check('chat.wake', subjectOf('member'), { ...policy, adminOnlyGroups: [] }, group).required).toBe('member')
  })

  it('keeps a stricter override instead of weakening it to admin', () => {
    const strict: FencePolicy = { ...restricted, overrides: { 'chat.wake': 'owner' } }
    expect(check('chat.wake', subjectOf('admin'), strict, group)).toEqual({
      allowed: false,
      role: 'admin',
      capability: 'chat.wake',
      required: 'owner',
      reason: 'role-too-low',
    })
  })

  it('does not let a loosened override punch a hole in the group rule', () => {
    const loose: FencePolicy = { ...restricted, overrides: { 'chat.wake': 'guest' } }
    expect(check('chat.wake', subjectOf('member'), loose, group).required).toBe('admin')
    expect(check('chat.wake', subjectOf('member'), loose, group).allowed).toBe(false)
  })
})

describe('overrides', () => {
  it('can raise a bar', () => {
    const raised: FencePolicy = { overrides: { 'ticket.dispatch': 'admin' } }
    expect(check('ticket.dispatch', subjectOf('member'), raised)).toEqual({
      allowed: false,
      role: 'member',
      capability: 'ticket.dispatch',
      required: 'admin',
      reason: 'role-too-low',
    })
  })

  it('can lower a bar, including one the fence guards hardest — no capability is special-cased', () => {
    const lowered: FencePolicy = { overrides: { 'panel.settings': 'member' } }
    expect(check('panel.settings', subjectOf('member'), lowered)).toEqual({
      allowed: true,
      role: 'member',
      capability: 'panel.settings',
      required: 'member',
      reason: 'ok',
    })
  })

  it('ignores an override that is not a role name and falls back to the default', () => {
    for (const bogus of ['root', 'Admin', '', ' admin', 'toString']) {
      const typo: FencePolicy = { overrides: { 'panel.settings': bogus } }
      expect(check('panel.settings', subjectOf('admin'), typo)).toEqual({
        allowed: false,
        role: 'admin',
        capability: 'panel.settings',
        required: 'owner',
        reason: 'role-too-low',
      })
    }
  })

  it('leaves capabilities it does not mention alone', () => {
    const partial: FencePolicy = { overrides: { 'chat.wake': 'guest' } }
    expect(check('ticket.control', subjectOf('member'), partial).required).toBe('admin')
    expect(check('panel.board.write', subjectOf('member'), partial).required).toBe('admin')
  })
})

describe('unknown capabilities fail closed', () => {
  it('refuses a name the fence does not know and asks for the top rank', () => {
    expect(check('chat.shout', subjectOf('member'), policy)).toEqual({
      allowed: false,
      role: 'member',
      capability: 'chat.shout',
      required: 'owner',
      reason: 'unknown-capability',
    })
  })

  it('refuses it even for the owner: unknown means unanswerable, not "probably fine"', () => {
    expect(check('ticket.cancel', subjectOf('owner'), policy).allowed).toBe(false)
    expect(check('ticket.cancel', subjectOf('owner'), policy).reason).toBe('unknown-capability')
  })

  it('is case- and typo-sensitive rather than guessing a near match', () => {
    for (const near of ['Chat.wake', 'chat.wake ', 'panel.board', '']) {
      const verdict = check(near, subjectOf('owner'), policy)
      expect(verdict.allowed).toBe(false)
      expect(verdict.reason).toBe('unknown-capability')
      expect(verdict.required).toBe('owner')
    }
  })

  it('still reports the rank it resolved', () => {
    expect(check('chat.shout', { id: '9001' }, policy).role).toBe('owner')
    expect(check('chat.shout', { id: '' }, policy).role).toBe('guest')
  })

  it('scopes a platform-qualified owner entry to the platform it names', () => {
    const scoped: FencePolicy = { owners: ['onebot:9001', 'github:500'] }
    const here: FenceThread = { channel: 'group', channelId: '747348481', source: 'onebot' }
    const telegram: FenceThread = { channel: 'group', channelId: '747348481', source: 'telegram' }
    const issue: FenceThread = { channel: 'issue', channelId: 'acme/widgets#1', source: 'github' }
    expect(check('chat.wake', { id: '9001' }, scoped, here).role).toBe('owner')
    expect(check('chat.wake', { id: '500' }, scoped, issue).role).toBe('owner')
    // The whole reason the prefix exists: a QQ number is also a plausible
    // Telegram user id, and a bare entry quietly makes one person an owner on
    // both.
    expect(check('chat.wake', { id: '9001' }, scoped, telegram).role).toBe('member')
    expect(check('chat.wake', { id: '9001' }, scoped, issue).role).toBe('member')
  })

  it('keeps a bare owner entry meaning every platform, so existing config still works', () => {
    const bare: FencePolicy = { owners: ['9001'] }
    expect(check('chat.wake', { id: '9001' }, bare, { channel: 'issue', channelId: 'a/b#1', source: 'github' }).role).toBe('owner')
  })
})

describe('purity', () => {
  it('answers the same question the same way twice', () => {
    const subject: Subject = { id: '10002', roles: ['admin'] }
    expect(check('ticket.control', subject, policy, group)).toEqual(check('ticket.control', subject, policy, group))
  })

  it('writes nothing back into the policy it was handed', () => {
    const mutable = { owners: ['9001'], admins: ['8001'], adminOnlyGroups: ['747348481'], overrides: { 'chat.wake': 'admin' } }
    const before = JSON.stringify(mutable)
    check('chat.wake', subjectOf('member'), mutable, group)
    check('chat.wake', { id: '9001', roles: [] }, mutable, group)
    expect(JSON.stringify(mutable)).toBe(before)
  })

  it('leaves the shared tables untouched', () => {
    check('panel.settings', subjectOf('guest'), { overrides: { 'panel.settings': 'guest' } })
    expect(DEFAULT_POLICY).toEqual(EXPECTED_BARS)
    expect(ROLE_RANK).toEqual({ guest: 0, member: 1, admin: 2, owner: 3 })
  })

  it('depends only on the values it is given, not on object identity', () => {
    const copy: FencePolicy = { owners: ['9001'], admins: ['8001'] }
    expect(check('ticket.control', { id: '8001' }, copy)).toEqual(check('ticket.control', { id: '8001' }, policy))
  })
})
