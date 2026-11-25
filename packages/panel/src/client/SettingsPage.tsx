/**
 * The settings view: sections on the left, one card per config row on the right.
 *
 * Two panes rather than a router: the panel is one page inside the shell's main
 * area, so a route would fight the shell's own. Which section is open is state
 * the dashboard can set, which is how its cards link straight to a row.
 *
 * @module @super110/panel/client/SettingsPage
 */

import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { ChoiceTable, ConfigEntry, ModelCatalog, SettingsSection, SettingsSnapshot, SourceHealth } from './api.ts'
import { saveSettings } from './api.ts'
import { rowLabel } from './names.ts'
import { sectionComponent, sectionHeaderComponent } from './sections.ts'
import type { SourceKind } from './api.ts'
import { SchemaForm } from './schema-form.tsx'
import type { GroupClaim } from './schema-patch.ts'

/** How a card reports the outcome of a write. */
interface Note {
  readonly tone: 'ok' | 'warn' | 'error'
  readonly text: string
}

export interface SettingsPageProps {
  readonly botId: string
  readonly snapshot: SettingsSnapshot | undefined
  readonly catalog: ModelCatalog | undefined
  /** Section id — or a row id — to show; owned by the dashboard so a card can link in. */
  readonly activeId: string | undefined
  readonly onSelect: (id: string) => void
  /** Reload the document; called after a write so the form shows what landed. */
  readonly onReload: () => void
  /** Value domains the host owns (agent presets, permission presets). */
  readonly choices?: ChoiceTable | undefined
  /** What every live source says about itself; the header area draws it. */
  readonly sources?: readonly SourceHealth[] | undefined
  /** Every registered source kind, so an adapter with nothing running still says so. */
  readonly kinds?: readonly SourceKind[] | undefined
  /** Ask the host to restart one adapter. */
  readonly onReconnect?: ((kind: string, instance: string) => void) | undefined
  readonly error?: string | undefined
}

/**
 * The colour of one rail item's lamp.
 *
 * Four answers, because "not running" has two causes worth telling apart: a
 * live instance that lost its link (red — something broke) and a kind with no
 * instance at all (grey — nothing was started, which is what a disabled adapter
 * looks like from here).
 *
 * @param id - section id, which is the source kind for an adapter.
 * @param sources - every live source.
 * @param kinds - every registered kind.
 * @param isAdapter - whether this section belongs to the adapter block. An
 *   adapter whose credentials are empty never registers its kind at all (it
 *   returns before doing so), so without this the one adapter a person most
 *   needs to see the state of would be the one with no lamp.
 */
export function lampOf(
  id: string,
  sources: readonly SourceHealth[],
  kinds: readonly SourceKind[],
  isAdapter: boolean,
): 'up' | 'connecting' | 'down' | 'off' | undefined {
  const live = sources.filter((health) => health.kind === id)
  if (live.length === 0) {
    if (kinds.some((entry) => entry.kind === id)) return 'off'
    return isAdapter ? 'off' : undefined
  }
  const links = live.map((health) => health.status?.link ?? 'down')
  if (links.includes('up')) return 'up'
  if (links.includes('connecting')) return 'connecting'
  return 'down'
}
/**
 * The section to show.
 *
 * A dashboard card links to a row, not to a section id, so a row id resolves to
 * the section holding it. That keeps the link working when the host regroups
 * its sections — which is its call, not this page's.
 *
 * @param sections - sections in display order.
 * @param wanted - section id or a row id inside it.
 * @returns the matching section, or the first one.
 */
function pickSection(
  sections: readonly SettingsSection[],
  wanted: string | undefined,
): SettingsSection | undefined {
  if (wanted === undefined) return sections[0]
  const byId = sections.find((section) => section.id === wanted)
  if (byId !== undefined) return byId
  return sections.find((section) => section.entries.some((entry) => entry.ns === wanted)) ?? sections[0]
}

/** One block of the rail: an optional heading and the sections under it. */
interface RailBlock {
  readonly name: string | undefined
  readonly sections: readonly SettingsSection[]
}

/**
 * Cut the rail into its blocks.
 *
 * A deployment's own settings come first and unnamed; a package that named a
 * group (an adapter) is listed below it under that heading. Block order is the
 * first sort key, because otherwise a group is split into three rail positions
 * by whatever `order` its members happened to pick.
 *
 * @param sections - every section the host reported.
 * @returns the blocks, in rail order.
 */
function railOf(sections: readonly SettingsSection[]): readonly RailBlock[] {
  const named = (section: SettingsSection): number => (section.group === undefined ? 0 : 1)
  const ordered = [...sections].sort((left, right) => named(left) - named(right) || left.order - right.order)
  const blocks: { name: string | undefined; sections: SettingsSection[] }[] = []
  for (const section of ordered) {
    const last = blocks[blocks.length - 1]
    if (last !== undefined && last.name === section.group) last.sections.push(section)
    else blocks.push({ name: section.group, sections: [section] })
  }
  return blocks
}

/** The outcome line a card shows after a write. */
function NoteLine({ note }: { readonly note: Note | undefined }): ReactElement | null {
  if (note === undefined) return null
  const className = note.tone === 'error' ? 's110-error' : note.tone === 'warn' ? 's110-warn' : 's110-sub'
  return <span className={className}>{note.text}</span>
}

/** One config row: its title, its schema-driven fields and its own save button. */
function EntryCard({
  botId,
  entry,
  groups,
  showTitle,
  choices,
  onReload,
}: {
  readonly botId: string
  readonly entry: ConfigEntry
  readonly groups: readonly GroupClaim[]
  /** Whether the section shows more than one row; one row is already named by the rail. */
  readonly showTitle: boolean
  readonly choices?: ChoiceTable | undefined
  readonly onReload: () => void
}): ReactElement {
  const [patch, setPatch] = useState<Record<string, unknown>>({})
  const [note, setNote] = useState<Note | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const changed = Object.keys(patch).length > 0

  const save = async (): Promise<void> => {
    setBusy(true)
    setNote(undefined)
    try {
      const result = await saveSettings(entry.ns, patch, entry.revision, botId)
      if (result.ok) {
        setPatch({})
        setNote({ tone: 'ok', text: '已保存' })
        onReload()
        return
      }
      setNote({ tone: result.conflict ? 'warn' : 'error', text: result.message })
      // A conflict means someone else already wrote this row: their value is the
      // newer truth, so reload instead of pushing our patch over it.
      if (result.conflict) onReload()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="s110-card">
      {/* The save sticks to the top with the title: a row of this height is
          longer than the viewport, and a button at the bottom would mean
          scrolling past everything you did not change to save what you did. */}
      <header>
        {/* The rail already says what this page is; printing the row's name
            again over the first field is one level of naming too many. The
            name survives on the button, where a reader of either kind needs it. */}
        {showTitle ? <span>{rowLabel(entry.ns)}</span> : null}
        <span className="s110-spacer" />
        <NoteLine note={note} />
        <button
          className="s110-save"
          type="button"
          aria-label={'保存 ' + rowLabel(entry.ns)}
          disabled={!changed || busy}
          onClick={() => void save()}
        >
          {busy ? '保存中' : '保存'}
        </button>
      </header>
      <SchemaForm
        key={'fields-' + entry.revision}
        entry={entry}
        groups={groups}
        choices={choices}
        onChange={setPatch}
      />
    </section>
  )
}

/** Every row of a section that draws itself as schema-driven cards. */
function GenericSection({
  botId,
  section,
  choices,
  onReload,
}: {
  readonly botId: string
  readonly section: SettingsSection
  readonly choices?: ChoiceTable | undefined
  readonly onReload: () => void
}): ReactElement {
  if (section.entries.length === 0) return <div className="s110-empty">没有可编辑的配置</div>
  const groups = section.groups ?? []
  return (
    <>
      {section.entries.map((entry) => (
        <EntryCard
          botId={botId}
          key={entry.ns}
          entry={entry}
          groups={groups}
          showTitle={section.entries.length > 1}
          choices={choices}
          onReload={onReload}
        />
      ))}
    </>
  )
}

/**
 * Draw the settings view.
 *
 * @param props - the document, the open section and the reload sink.
 * @returns the rail and the open section.
 */
export function SettingsPage({
  botId,
  snapshot,
  catalog,
  activeId,
  onSelect,
  onReload,
  choices,
  sources,
  kinds,
  onReconnect,
  error,
}: SettingsPageProps): ReactElement {
  const sections = useMemo(
    () => [...(snapshot === undefined ? [] : snapshot.sections)].sort((left, right) => left.order - right.order),
    [snapshot],
  )
  const rail = useMemo(() => railOf(sections), [sections])
  const section = pickSection(sections, activeId)

  if (snapshot === undefined || section === undefined) {
    return (
      <div className="s110-split">
        <nav className="s110-rail" />
        <div className="s110-stack">
          {error === undefined
            ? <div className="s110-empty">没有可编辑的配置</div>
            : <div className="s110-error">{error}</div>}
        </div>
      </div>
    )
  }

  // A section may draw itself (the model row is a picker, not three text
  // boxes). Asked of this package's own claim map rather than of the shell's
  // child-slot render face: that face renders an empty node for a slot nobody
  // registered into and cannot be asked whether anyone did, so branching on it
  // drew an empty pane. See sections.ts.
  const Claimed = sectionComponent(section.id)
  const Header = sectionHeaderComponent(section.id)

  return (
    <div className="s110-split">
      <nav className="s110-rail">
        {rail.map((block) => (
          <div className="s110-railgroup" key={block.name ?? 'panel'}>
            {block.name === undefined ? null : <div className="s110-railname">{block.name}</div>}
            {block.sections.map((entry) => {
              // An adapter's rail item carries its own state: the question "is
              // this one even on" is asked from here, before the page is open.
              // A named rail block is by definition a thing that can be unplugged;
              // the unnamed block is this deployment's own settings.
              const lamp = lampOf(entry.id, sources ?? [], kinds ?? [], block.name !== undefined)
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-current={entry.id === section.id}
                  onClick={() => onSelect(entry.id)}
                >
                  <span>{entry.title}</span>
                  {lamp === undefined ? null : <i className="s110-rail-lamp" data-link={lamp} />}
                </button>
              )
            })}
          </div>
        ))}
        <div className="s110-path" title={snapshot.documentPath}>{snapshot.documentPath}</div>
      </nav>
      <div className="s110-stack">
        {error === undefined ? null : <div className="s110-error">{error}</div>}
        {/* The header answers "is this running" before the fields answer "what
            is it set to": a person opens an adapter's page to find out why it
            went quiet, not to read its endpoint back. */}
        {Header === undefined ? null : (
              <Header
                section={section}
                sources={sources ?? []}
                kinds={kinds ?? []}
                onReconnect={onReconnect ?? (() => {})}
              />
            )}
        {Claimed === undefined
          ? <GenericSection botId={botId} section={section} choices={choices} onReload={onReload} />
          : <Claimed section={section} catalog={catalog} onReload={onReload} />}
      </div>
    </div>
  )
}
