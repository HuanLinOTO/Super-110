/**
 * Evidence that a Worker operated a delivered interface for real.
 *
 * A screenshot or a passing unit test does not show that an app responds to a
 * person; a computer-use run that clicked through it does. The Worker side
 * renders each run as a text artifact with this shape, and the Bot accepts an
 * interactive ticket as verified only when it cites a completed one.
 */
export const UI_INTERACTION_PREFIX = 'ui-interaction-'

export interface UiInteractionRecord {
  readonly task: string
  readonly url?: string | undefined
  readonly status: 'completed' | 'blocked' | 'incomplete'
  readonly turns: number
  readonly actions: number
  readonly report: string
}

/** Cuts on a character boundary so the result is at most `limit` UTF-8 bytes. */
function truncate(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text
  let bytes = Buffer.byteLength('…')
  let kept = ''
  for (const character of text) {
    bytes += Buffer.byteLength(character)
    if (bytes > limit) break
    kept += character
  }
  return kept + '…'
}

/** Renders one run; the task and report are capped so the artifact fits any transport limit. */
export function renderUiInteraction(sequence: number, record: UiInteractionRecord): { name: string; body: string } {
  return {
    name: `${UI_INTERACTION_PREFIX}${sequence}.md`,
    body: [
      '# UI interaction',
      '',
      `status: ${record.status}`,
      `actions: ${record.actions}`,
      `turns: ${record.turns}`,
      ...(record.url === undefined ? [] : [`url: ${truncate(record.url, 500)}`]),
      '',
      '## Task',
      truncate(record.task, 3_000),
      '',
      '## Report',
      truncate(record.report.trim(), 12_000) || '(no report)',
    ].join('\n'),
  }
}

/** True for a rendered run that finished its task with at least one real action. */
export function isCompletedUiInteraction(artifact: { readonly name: string; readonly body: string }): boolean {
  if (!artifact.name.startsWith(UI_INTERACTION_PREFIX)) return false
  const actions = /^actions: (\d+)$/mu.exec(artifact.body)
  return /^status: completed$/mu.test(artifact.body) && actions !== null && Number(actions[1]) > 0
}
