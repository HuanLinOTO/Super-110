import { describe, expect, it } from 'vitest'
import { pageHtml } from '../src/page.ts'

const html = pageHtml('/super110')

describe('page shape', () => {
  it('carries the three blocks and nothing else', () => {
    expect(html.match(/<h2>/g)?.length).toBe(3)
    expect(html).toContain('票据')
    expect(html).toContain('群策略')
    expect(html).toContain('出站预览')
  })

  it('does not explain itself in prose', () => {
    // Section names and field names say what each block is; anything else is a
    // paragraph a person learns to skip.
    expect(html).not.toContain('<h1')
    expect(html).not.toContain('<p')
    expect(html).not.toContain('<small')
  })

  it('loads nothing from the network, so it works on a machine with no npm', () => {
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).not.toMatch(/\ssrc=/)
    expect(html).not.toMatch(/\shref=/)
    expect(html).toContain('<style>')
  })

  it('renders ticket text as text, never as markup', () => {
    // Ticket goals are written by a model: the renderer must not be able to
    // splice them into the document as HTML.
    expect(html).not.toContain('innerHTML')
    expect(html).toContain('textContent')
  })

  it('shows the group policy read-only, because config is written on the settings page', () => {
    for (const field of ['allowGroups', 'adminOnlyGroups', 'allowPrivate', 'owners']) {
      expect(html).toContain('id="' + field + '"')
    }
    // A second write path over the profile document is a second truth: the block
    // renders the lists and carries no form, no save button and no PUT.
    expect(html).not.toContain('policyForm')
    expect(html).not.toContain('"PUT"')
    expect(html).not.toContain('/api/groups')
    expect(html).not.toContain('保存')
  })

  it('still offers both outbound kinds in the preview', () => {
    expect(html).toContain('<option value="progress">')
    expect(html).toContain('<option value="conclusion">')
  })

  it('picks the policy up from the event stream, and from the read route when there is none', () => {
    expect(html).toContain('policy(data.groups)')
    expect(html).toContain('"/api/group-policy"')
  })

  it('derives every URL from the prefix it is served under', () => {
    expect(html).toContain('var BASE = "/super110";')
    expect(html).toContain('"/api/events"')
    expect(html).toContain('"/api/tickets/"')
    expect(pageHtml('/ops')).toContain('var BASE = "/ops";')
  })
})
