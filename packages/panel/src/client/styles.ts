/**
 * One `s110-*` stylesheet for both views.
 *
 * Inline and hand-written because this half ships inside the shell's bundle:
 * a CSS import would need a bundler plugin the shell does not run for plugins,
 * and a UI framework would be a dependency the panel does not need for two
 * views. Colour comes from `currentColor` so light and dark both work without
 * a theme lookup.
 *
 * @module @super110/panel/client/styles
 */

export const STYLES = [
  // The shell's main panel is a flex column that clips: it hands a page the
  // full height and scrolls nothing itself. A page that neither fills that
  // height nor scrolls its own body therefore loses its tail — which is exactly
  // what twenty-four config fields became. Every view below is a scroll
  // container for that reason, and every scroll container needs min-height: 0
  // to be allowed to shrink instead of pushing its parent open.
  '.s110 { display: flex; flex-direction: column; gap: 16px; box-sizing: border-box; height: 100%; min-height: 0; padding: 20px 24px; font: 13px/1.5 system-ui, sans-serif; color: inherit; }',
  '.s110 ::-webkit-scrollbar { width: 10px; height: 10px; }',
  '.s110 ::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 8px; background-clip: content-box; background-color: color-mix(in srgb, currentColor 22%, transparent); }',
  '.s110 ::-webkit-scrollbar-thumb:hover { background-color: color-mix(in srgb, currentColor 36%, transparent); }',
  '.s110 ::-webkit-scrollbar-track { background: transparent; }',
  '.s110-top { display: flex; flex: none; align-items: center; gap: 16px; }',
  '.s110-top .s110-spacer { flex: 1; }',
  '.s110-title { font-size: 15px; font-weight: 600; letter-spacing: .01em; }',
  '.s110-gear { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid transparent; border-radius: 9px; background: transparent; color: inherit; cursor: pointer; opacity: .6; }',
  '.s110-gear:hover { opacity: 1; border-color: color-mix(in srgb, currentColor 22%, transparent); }',
  '.s110-gear[aria-pressed="true"] { opacity: 1; border-color: color-mix(in srgb, currentColor 32%, transparent); }',
  '.s110-board { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); align-content: start; }',
  // The ticket card carries the longest text on the page, so it gets the wide
  // slot; the two small ones stay readable at one column.
  '.s110-card[data-wide] { grid-column: span 2; }',
  '@media (max-width: 760px) { .s110-card[data-wide] { grid-column: auto; } }',
  '.s110-card { display: grid; gap: 10px; min-width: 0; padding: 14px 16px; border: 1px solid color-mix(in srgb, currentColor 14%, transparent); border-radius: 12px; }',
  // The head sticks to the top of the scrolling column: the row it titles is
  // taller than the viewport, and its save button belongs to the row, not to
  // whichever part of it happens to be on screen. `Canvas` is the system's
  // own surface colour, so the strip stays opaque in light and dark alike.
  '.s110-card > header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 8px; padding: 2px 0 8px; font-weight: 600; background: Canvas; }',
  '.s110-card > header .s110-spacer { flex: 1; }',
  '.s110-figure { font-size: 22px; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }',
  '.s110-figure > * + * { margin-left: 12px; }',
  '.s110-unit { font-size: 12px; font-weight: 400; opacity: .6; }',
  '.s110-kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 10px; font-size: 12px; }',
  '.s110-kv dt { opacity: .6; }',
  '.s110-kv dd { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  // The board is a dashboard, not a log: six tickets must not stretch the page.
  '.s110-list { display: grid; gap: 8px; max-height: 300px; overflow: auto; align-content: start; }',
  '.s110-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 10px; align-items: start; padding: 8px 10px; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 10px; }',
  // Two lines, then ellipsis: a goal written by a model can run for a paragraph, and left
  // unclamped one ticket pushes the whole dashboard's first column down the page.
  '.s110-goal { font-weight: 550; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }',
  // One line, ellipsised: the sub-line is a hint about where a ticket came from,
  // not the content of it, and three wrapped lines push the goal out of view.
  '.s110-sub { opacity: .68; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  '.s110-badge { align-self: start; padding: 2px 8px; border-radius: 999px; font-size: 11px; letter-spacing: .02em; border: 1px solid currentColor; opacity: .85; white-space: nowrap; }',
  '.s110-badge[data-kind="waiting"] { color: #c2410c; }',
  '.s110-badge[data-kind="working"] { color: #a16207; }',
  '.s110-badge[data-kind="ended"] { color: #6b7280; }',
  '.s110-actions { display: flex; gap: 6px; }',
  '.s110-actions button { font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-actions button:hover { border-color: currentColor; }',
  '.s110-link { font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-link:hover { border-color: currentColor; }',
  // A whole card that opens the settings view: a button element keeps it focusable.
  '.s110-cardlink { font: inherit; color: inherit; text-align: left; cursor: pointer; background: transparent; }',
  '.s110-cardlink:hover { border-color: color-mix(in srgb, currentColor 32%, transparent); }',
  '.s110-cardlink > header { font-weight: 600; }',
  '.s110-empty { opacity: .55; font-size: 12px; }',
  '.s110-error { color: #b91c1c; font-size: 12px; }',
  '.s110-warn { color: #b45309; font-size: 12px; }',
  // Two panes that scroll independently: the rail keeps the section list in
  // view while a long form moves under it.
  '.s110-split { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(150px, 200px) minmax(0, 1fr); gap: 24px; }',
  '.s110-rail { display: grid; gap: 2px; align-content: start; min-width: 0; min-height: 0; overflow-y: auto; }',
  '.s110-rail button { font: inherit; text-align: left; padding: 7px 10px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-rail button:hover { opacity: 1; }',
  '.s110-rail button[aria-current="true"] { opacity: 1; border-color: color-mix(in srgb, currentColor 26%, transparent); background: color-mix(in srgb, currentColor 6%, transparent); }',
  '.s110-path { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; opacity: .45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-stack { display: grid; gap: 14px; align-content: start; min-width: 0; min-height: 0; overflow-y: auto; padding-right: 4px; }',
  '.s110-form { display: grid; gap: 18px; }',
  // A titled block of fields: the heading says what the next few controls have
  // in common, and the hairline under each field is what makes the block read as
  // a list rather than as one tall box.
  '.s110-block { display: grid; gap: 0; }',
  '.s110-blockname { margin: 0 0 2px; font-size: 11.5px; font-weight: 600; letter-spacing: .04em; opacity: .48; }',
  '.s110-field { display: grid; gap: 5px; min-width: 0; padding: 8px 0; border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent); }',
  '.s110-block > .s110-field:first-of-type, .s110-block > .s110-group:first-of-type { border-top: 0; padding-top: 2px; }',
  // The name line: what it is called on the left, what kind of value it takes on
  // the right — the second half is the answer to "is this a number or a list?",
  // which a bare input box does not give until it is focused.
  '.s110-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; }',
  '.s110-head .s110-spacer { flex: 1; }',
  '.s110-name { font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-type { flex: none; font-size: 11px; opacity: .42; white-space: nowrap; }',
  '.s110-range { flex: none; font-size: 11px; opacity: .42; font-variant-numeric: tabular-nums; white-space: nowrap; }',
  '.s110-hint { margin: 0; font-size: 11.5px; line-height: 1.45; opacity: .52; }',
  '.s110-label { font-size: 12.5px; font-weight: 500; }',
  '.s110-input { width: 100%; box-sizing: border-box; font: inherit; font-size: 12px; padding: 6px 8px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 8px; background: transparent; color: inherit; }',
  '.s110-input:focus { outline: none; border-color: color-mix(in srgb, currentColor 45%, transparent); }',
  'textarea.s110-input { min-height: 60px; resize: vertical; font-family: inherit; }',
  '.s110-group { display: grid; gap: 0; padding: 6px 0 6px 12px; border-left: 1px solid color-mix(in srgb, currentColor 14%, transparent); }',
  '.s110-groupname { font-size: 12px; font-weight: 600; opacity: .6; padding-bottom: 4px; }',
  '.s110-group > .s110-field:first-of-type { border-top: 0; padding-top: 2px; }',
  '.s110-tick { display: flex; align-items: center; gap: 8px; min-width: 0; }',
  '.s110-save { flex: none; font: inherit; font-size: 12px; font-weight: 400; padding: 4px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 26%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-save:hover:not(:disabled) { border-color: currentColor; }',
  '.s110-save:disabled { opacity: .35; cursor: default; }',
  // The kind badge and the rendered message stack; side by side they fight for the same line.
  '.s110-result { display: grid; gap: 6px; justify-items: start; }',
  // A select inside an action row keeps its own width; the form's full-width rule is for stacked fields.
  '.s110-actions select.s110-input { width: auto; }',
  '.s110-pre { margin: 0; font-size: 12px; white-space: pre-wrap; word-break: break-word; opacity: .85; }',
  '@media (max-width: 680px) { .s110-split { grid-template-columns: minmax(0, 1fr); } }',
].join('\n')
