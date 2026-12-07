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
  //
  // The background is one step away from `Canvas` so a card can be `Canvas` and
  // still read as raised. Mixing currentColor into it moves in the right
  // direction in both themes without naming a colour.
  '.s110 { display: flex; flex-direction: column; gap: 16px; box-sizing: border-box; height: 100%; min-height: 0; padding: 20px 24px; font: 13px/1.5 system-ui, sans-serif; color: inherit; background: color-mix(in srgb, Canvas 96%, currentColor); }',
  '.s110 ::-webkit-scrollbar { width: 10px; height: 10px; }',
  '.s110 ::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 8px; background-clip: content-box; background-color: color-mix(in srgb, currentColor 22%, transparent); }',
  '.s110 ::-webkit-scrollbar-thumb:hover { background-color: color-mix(in srgb, currentColor 36%, transparent); }',
  '.s110 ::-webkit-scrollbar-track { background: transparent; }',
  '.s110-top { display: flex; flex: none; align-items: center; gap: 22px; }',
  '.s110-top .s110-spacer { flex: 1; }',
  '.s110-topleft { display: flex; align-items: center; gap: 8px; min-width: 0; }',
  '.s110-title { font-size: 15px; font-weight: 600; letter-spacing: .01em; }',
  '.s110-back { display: grid; place-items: center; width: 26px; height: 26px; padding: 0; border: 1px solid transparent; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; opacity: .55; }',
  '.s110-back:hover { opacity: 1; border-color: color-mix(in srgb, currentColor 22%, transparent); }',
  // The three counts sit on the title line, not in a card: they are the page's
  // summary, and a card around them was a box drawn around a box.
  '.s110-stats { display: flex; align-items: flex-end; gap: 20px; }',
  '.s110-stat { display: grid; justify-items: center; gap: 1px; font-variant-numeric: tabular-nums; }',
  '.s110-stat b { font-size: 20px; font-weight: 600; line-height: 1.15; letter-spacing: -.02em; }',
  '.s110-stat i { font-size: 11px; font-style: normal; opacity: .5; }',
  // One colour in the whole page, spent on the only number that changes while
  // you are looking at it.
  '.s110-stat[data-live] b { color: #2563eb; }',
  '.s110-gear { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid transparent; border-radius: 9px; background: transparent; color: inherit; cursor: pointer; opacity: .6; }',
  '.s110-gear:hover { opacity: 1; border-color: color-mix(in srgb, currentColor 22%, transparent); }',
  '.s110-confirm { display: inline-flex; align-items: center; gap: 2px; }',
  '.s110-danger, .s110-plain { padding: 5px 10px; border: 1px solid transparent; border-radius: 8px; background: transparent; font: inherit; font-size: 12px; cursor: pointer; }',
  '.s110-danger { color: #b91c1c; border-color: color-mix(in srgb, #b91c1c 34%, transparent); }',
  '.s110-danger:hover { background: color-mix(in srgb, #b91c1c 9%, transparent); }',
  '.s110-plain { opacity: .65; }',
  '.s110-plain:hover { opacity: 1; }',
  '.s110-gear[aria-pressed="true"] { opacity: 1; border-color: color-mix(in srgb, currentColor 32%, transparent); }',
  // Two columns: tickets own the width, the policy card is a fixed rail. The
  // whole thing scrolls as one, so a long ticket list never strands the rail.
  '.s110-main { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: grid; gap: 16px; grid-template-columns: minmax(0, 1fr) 300px; align-content: start; align-items: start; padding-right: 4px; }',
  '.s110-col { display: grid; gap: 14px; align-content: start; min-width: 0; }',
  '@media (max-width: 940px) { .s110-main { grid-template-columns: minmax(0, 1fr); } }',
  // The list view is one column: the rail belongs to the board, and a report
  // squeezed into 300px is not a report.
  '.s110-main[data-single] { grid-template-columns: minmax(0, 1fr); }',
  // One ticket, one card. A card per ticket is what makes the report readable:
  // in a shared list the goal, the place and the outcome compete for one line.
  '.s110-ticket { display: grid; gap: 10px; min-width: 0; padding: 14px 16px; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 12px; background: Canvas; }',
  // The board shows one ticket and the whole card opens the list, so it is a
  // button: same box, same text alignment, no inner buttons to aim around.
  '.s110-ticketopen { width: 100%; font: inherit; color: inherit; text-align: left; cursor: pointer; }',
  '.s110-ticketopen:hover { border-color: color-mix(in srgb, currentColor 30%, transparent); }',
  '.s110-open { flex: none; font-size: 12px; opacity: .45; font-variant-numeric: tabular-nums; }',
  '.s110-ticketopen:hover .s110-open { opacity: .85; }',
  '.s110-tickethead { display: flex; align-items: center; gap: 10px; min-width: 0; }',
  '.s110-tickethead .s110-spacer { flex: 1; }',
  '.s110-meta { font-size: 12px; opacity: .5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  // The outcome, in the shape it arrived in: one line, monospace, ellipsised.
  // A tooltip carries the whole thing — the line is for scanning, not reading.
  '.s110-report { padding: 9px 11px; border-radius: 9px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 1.5; background: color-mix(in srgb, currentColor 6%, transparent); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  // Two buttons per ticket drown the line above them, so they appear under the
  // pointer. Keyboard users get them on focus; touch has no hover at all.
  '.s110-ticketact { opacity: 0; transition: opacity .12s ease; }',
  '.s110-ticket:hover .s110-ticketact, .s110-ticketact:focus-within { opacity: 1; }',
  '@media (hover: none) { .s110-ticketact { opacity: 1; } }',
  '.s110-card { display: grid; gap: 10px; min-width: 0; padding: 14px 16px; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 12px; background: Canvas; }',
  // The head sticks to the top of the scrolling column: the row it titles is
  // taller than the viewport, and its save button belongs to the row, not to
  // whichever part of it happens to be on screen. `Canvas` is the system's
  // own surface colour, so the strip stays opaque in light and dark alike.
  '.s110-card > header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 8px; padding: 2px 0 8px; font-size: 14px; font-weight: 600; background: Canvas; }',
  '.s110-card > header .s110-spacer { flex: 1; }',
  // Two half-width cards under the tickets. They pair because both answer
  // "what will actually go out", one for the route and one for the words.
  '.s110-pair { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); align-items: start; }',
  '.s110-policy { display: grid; gap: 14px; padding-top: 2px; }',
  '.s110-policy h4 { margin: 0 0 6px; font-size: 11px; font-weight: 600; letter-spacing: .04em; opacity: .45; }',
  // "无" is a word, not an address: it keeps the single-line pill. Addresses get
  // one row each, in monospace, wrapping rather than truncating — the tail of a
  // channel id is the only part that identifies the conversation.
  '.s110-policy p { margin: 0; padding: 9px 11px; border-radius: 9px; font-size: 12px; background: color-mix(in srgb, currentColor 6%, transparent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-policy ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; max-height: 168px; overflow: auto; }',
  '.s110-policy li { padding: 7px 11px; border-radius: 9px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: color-mix(in srgb, currentColor 6%, transparent); overflow-wrap: anywhere; }',
  '.s110-kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 10px; font-size: 12px; }',
  '.s110-kv dt { opacity: .6; }',
  // Right-aligned: a value column that starts at a different x on every row is
  // a column of ragged text, and these three rows are read as a table.
  '.s110-kv dd { margin: 0; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  // Debug readings are a terminal, not a table: the value sits next to its name
  // instead of being flung to the far edge of a full-width card, and the column
  // is capped so a long path does not push the label off-screen.
  // The debug column is a dashboard, not a document: three short readings share a
  // row when there is room, and the people card — the only one whose content is
  // prose — takes the whole row. On a narrow screen everything stacks, which is
  // the same layout one column wide.
  '.s110-col[data-debug] { grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); }',
  '.s110-col[data-debug] > .s110-card[data-wide] { grid-column: 1 / -1; }',
  '.s110-kv[data-left] { grid-template-columns: max-content minmax(0, 1fr); }',
  '.s110-kv[data-left] dd { text-align: left; }',
  // One line, ellipsised: a goal written by a model can run for a paragraph,
  // and the card is a scannable row — the full text is in the tooltip.
  '.s110-goal { font-size: 14px; font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  // One line, ellipsised: the sub-line is a hint about where a row came from,
  // not the content of it, and three wrapped lines push its neighbours out.
  '.s110-sub { opacity: .68; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  // A filled pill rather than an outline: the fill is what makes it readable as
  // state at a glance, and `currentColor` derives the fill from the one colour
  // below, so light and dark both keep the same meaning.
  '.s110-badge { flex: none; padding: 2px 9px; border-radius: 999px; font-size: 11px; letter-spacing: .02em; white-space: nowrap; border: 1px solid color-mix(in srgb, currentColor 28%, transparent); background: color-mix(in srgb, currentColor 9%, transparent); }',
  '.s110-badge[data-kind="waiting"] { color: #c2410c; }',
  '.s110-badge[data-kind="working"] { color: #a16207; }',
  '.s110-badge[data-kind="ready"] { color: #15803d; }',
  '.s110-badge[data-kind="failed"] { color: #b91c1c; }',
  '.s110-badge[data-kind="dropped"] { color: #6b7280; }',
  '.s110-badge[data-kind="ended"] { color: #6b7280; }',
  '.s110-actions { display: flex; gap: 6px; }',
  '.s110-actions button { font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-actions button:hover { border-color: currentColor; }',
  '.s110-link { font: inherit; font-size: 12px; font-weight: 400; padding: 3px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-link:hover { border-color: currentColor; }',
  '.s110-link:disabled { opacity: .35; cursor: default; }',
  // The candidates as the dreaming session wrote them: monospace and line-broken,
  // capped so one long night cannot push the rest of the card out of view.
  '.s110-pre { margin: 0; max-height: 340px; overflow: auto; padding: 10px 12px; border-radius: 9px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; background: color-mix(in srgb, currentColor 6%, transparent); }',
  // A bare word that acts: for the one secondary action a card header carries,
  // a bordered button would compete with the card's own title.
  // One person, folded: the name, the first line of the impression, the date it
  // was rewritten. A dozen people fit on one screen because none of them is a
  // paragraph until it is opened. Every part is allowed to shrink — a row that
  // pushes its own card wider than the column is a row nobody can read.
  '.s110-dossier { min-width: 0; border-top: 1px solid color-mix(in srgb, currentColor 10%, transparent); padding: 8px 0 2px; }',
  '.s110-dossier:first-of-type { border-top: 0; padding-top: 0; }',
  '.s110-dossier summary { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 12.5px; cursor: pointer; }',
  // The platform's own triangle is a chrome-coloured glyph from another decade.
  '.s110-dossier summary::-webkit-details-marker { display: none; }',
  '.s110-dossier-name { flex: none; max-width: 45%; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-dossier-lead { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; opacity: .45; }',
  '.s110-dossier-meta { flex: none; font-size: 11.5px; opacity: .5; font-variant-numeric: tabular-nums; }',
  // A row with nothing clickable has no affordance, so the whole line answers the
  // pointer; once open, the lead goes away because the paragraph below is it.
  '.s110-dossier summary:hover { border-radius: 6px; background: color-mix(in srgb, currentColor 5%, transparent); }',
  '.s110-dossier[open] .s110-dossier-lead { display: none; }',
  // The impression itself: a paragraph, wrapped, never clipped. This is the one
  // place in the debug view where the text is the answer rather than a reading.
  '.s110-impression { margin: 7px 0 5px; font-size: 12.5px; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }',
  '.s110-text { font: inherit; font-size: 12px; font-weight: 400; padding: 2px 4px; border: 0; border-radius: 6px; background: transparent; color: #2563eb; cursor: pointer; }',
  '.s110-text:hover { text-decoration: underline; }',
  // A whole card that opens the settings view: a button element keeps it focusable.
  '.s110-cardlink { font: inherit; color: inherit; text-align: left; cursor: pointer; }',
  '.s110-cardlink:hover { border-color: color-mix(in srgb, currentColor 32%, transparent); }',
  '.s110-cardlink > header { font-weight: 600; }',
  '.s110-empty { opacity: .55; font-size: 12px; }',
  '.s110-error { color: #b91c1c; font-size: 12px; }',
  '.s110-warn { color: #b45309; font-size: 12px; }',
  // A value the page states rather than edits: same grid as an input, without
  // the box that would promise typing into it.
  '.s110-value { display: block; padding: 6px 2px; overflow-wrap: anywhere; }',
  // A live adapter, stated on one row: who it is, whether it is up, how much is
  // moving. The dot carries the state, so the words do not have to.
  '.s110-source { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 12px; }',
  '.s110-source-face { position: relative; flex: none; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 50%; background: color-mix(in srgb, currentColor 8%, transparent); }',
  '.s110-source-face img { width: 34px; height: 34px; border-radius: 50%; object-fit: cover; }',
  '.s110-dot { position: absolute; right: -1px; bottom: -1px; width: 9px; height: 9px; border: 2px solid Canvas; border-radius: 50%; background: #9ca3af; }',
  '.s110-dot[data-link="up"] { background: #22c55e; }',
  '.s110-dot[data-link="connecting"] { background: #f59e0b; }',
  '.s110-dot[data-link="down"] { background: #ef4444; }',
  '.s110-source-id { display: grid; gap: 1px; min-width: 0; }',
  '.s110-source-id b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-source-id small { font-size: 11.5px; opacity: .55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-source-rate { margin-left: auto; flex: none; display: flex; gap: 14px; font-size: 12px; font-variant-numeric: tabular-nums; opacity: .7; }',
  // The reconnect button sits after the rates, so the numbers stay aligned
  // across rows whether or not a row has one.
  // The rail item's lamp: grey when nothing was started (a disabled adapter),
  // green while the link is up, amber while it is dialling, red when it lost one.
  '.s110-rail-lamp { flex: none; margin-left: auto; width: 6px; height: 6px; border-radius: 50%; background: #9aa0a6; opacity: .5; }',
  '.s110-rail-lamp[data-link="up"] { background: #2e9e5b; opacity: 1; }',
  '.s110-rail-lamp[data-link="connecting"] { background: #d99a1a; opacity: 1; }',
  '.s110-rail-lamp[data-link="down"] { background: #d0453a; opacity: 1; }',
  '.s110-rail-lamp[data-link="off"] { background: #9aa0a6; opacity: .45; }',
  '.s110-source-retry { flex: none; margin-left: 14px; padding: 4px 10px; font-size: 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); background: transparent; color: inherit; cursor: pointer; opacity: .75; }',
  '.s110-source-retry:hover { opacity: 1; background: color-mix(in srgb, currentColor 8%, transparent); }',
  '.s110-source-retry:active { transform: translateY(1px); }',
  // Two panes that scroll independently: the rail keeps the section list in
  // view while a long form moves under it.
  '.s110-split { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(150px, 200px) minmax(0, 1fr); gap: 24px; }',
  '.s110-rail { display: grid; gap: 0; align-content: start; min-width: 0; min-height: 0; overflow-y: auto; }',
  // The rail is two kinds of thing: this deployment's own settings, and the
  // adapters plugged into it. A heading and a hairline between the blocks says
  // which is which; drawing a line between every button instead made six
  // switching costs out of one boundary.
  '.s110-railgroup { display: grid; gap: 2px; align-content: start; }',
  '.s110-railgroup + .s110-railgroup { margin-top: 8px; padding-top: 12px; border-top: 1px solid color-mix(in srgb, currentColor 18%, transparent); }',
  '.s110-railname { padding: 0 10px 6px; font-size: 11px; font-weight: 600; letter-spacing: .04em; opacity: .42; }',
  // Flex so an adapter's lamp can sit at the far end of the row while the
  // label keeps the left edge it shares with every other rail item.
  '.s110-rail button { display: flex; align-items: center; gap: 8px; font: inherit; text-align: left; padding: 7px 10px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; opacity: .7; overflow: hidden; }',
  '.s110-rail button > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-rail button:hover { opacity: 1; }',
  '.s110-rail button[aria-current="true"] { opacity: 1; border-color: color-mix(in srgb, currentColor 26%, transparent); background: color-mix(in srgb, currentColor 6%, transparent); }',
  '.s110-path { margin-top: 12px; padding: 0 10px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; opacity: .45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-stack { display: grid; gap: 14px; align-content: start; min-width: 0; min-height: 0; overflow-y: auto; padding-right: 4px; }',
  '.s110-form { display: grid; gap: 10px; }',
  // A titled block of fields: the heading says what the next few controls have
  // in common, and the hairline under each field is what makes the block read as
  // a list rather than as one tall box.
  '.s110-block { display: grid; gap: 0; }',
  // Between blocks the line has to be heavier than the one between fields, or
  // the whole page reads as one long list interrupted by stray headings.
  '.s110-block + .s110-block { padding-top: 16px; border-top: 1px solid color-mix(in srgb, currentColor 24%, transparent); }',
  '.s110-blockname { margin: 0 0 6px; font-size: 11.5px; font-weight: 600; letter-spacing: .04em; opacity: .48; }',
  // One field is two columns: what it is on the left, the box that holds it on
  // the right. The sentence belongs under the name, not under the box — a line
  // below a control reads as that value's caption, and someone scanning a
  // column of names never sees it.
  '.s110-field { display: grid; grid-template-columns: minmax(0, 1fr) 240px; gap: 2px 20px; align-items: start; min-width: 0; padding: 11px 0; border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent); }',
  '.s110-block > .s110-field:first-of-type, .s110-block > .s110-group:first-of-type { border-top: 0; padding-top: 2px; }',
  // A paragraph does not fit a column, so the row holding one keeps the width.
  '.s110-field[data-wide] { grid-template-columns: minmax(0, 1fr); }',
  '.s110-label { display: grid; gap: 2px; min-width: 0; }',
  '.s110-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; }',
  '.s110-name { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-range { flex: none; font-size: 11px; opacity: .42; font-variant-numeric: tabular-nums; white-space: nowrap; }',
  '.s110-hint { margin: 0; font-size: 11.5px; line-height: 1.45; opacity: .55; }',
  // The hint carries the whole row's opacity, so a link cannot be told apart by
  // being darker than the sentence around it — an anchor inherits that .55 and a
  // one-pixel underline at 11.5px disappears inside it. A thick underline is the
  // one signal that survives the fade.
  '.s110-hint a { color: inherit; text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 3px; }',
  '.s110-control { display: grid; align-content: start; min-width: 0; }',
  // A tick is its own control: it does not fill the column the boxes fill.
  '.s110-check { justify-self: start; width: 15px; height: 15px; margin: 3px 0 0; cursor: pointer; }',
  '.s110-input { width: 100%; box-sizing: border-box; font: inherit; font-size: 12px; padding: 6px 8px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 8px; background: transparent; color: inherit; }',
  '.s110-input:focus { outline: none; border-color: color-mix(in srgb, currentColor 45%, transparent); }',
  'textarea.s110-input { min-height: 74px; resize: vertical; font-family: inherit; }',
  '.s110-group { display: grid; gap: 0; padding: 6px 0 6px 12px; border-left: 1px solid color-mix(in srgb, currentColor 14%, transparent); }',
  '.s110-groupname { font-size: 12px; font-weight: 600; opacity: .6; padding-bottom: 4px; }',
  '.s110-group > .s110-field:first-of-type { border-top: 0; padding-top: 2px; }',
  '.s110-save { flex: none; font: inherit; font-size: 12px; font-weight: 400; padding: 4px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, currentColor 26%, transparent); background: transparent; color: inherit; cursor: pointer; }',
  '.s110-save:hover:not(:disabled) { border-color: currentColor; }',
  '.s110-save:disabled { opacity: .35; cursor: default; }',
  '@media (max-width: 820px) { .s110-field { grid-template-columns: minmax(0, 1fr); } }',
  '@media (max-width: 680px) { .s110-split { grid-template-columns: minmax(0, 1fr); } }',
].join('\n')

/**
 * The activity flow's own stylesheet, injected by it and by nothing else.
 *
 * The measurements are the shell's, not this package's: a 20px radius, a 16px
 * inset header, #f9fafb-ish fill, 16px between items. Borrowed on purpose — the
 * Conversation tab is one tab away, and a reader should not have to learn a
 * second layout to read the same events in the same order.
 *
 * Colour still comes from `Canvas` and `currentColor`, so the card follows the
 * theme the shell is in rather than naming a grey that only works in one. The
 * three named colours are one per direction, and each is only a border tint: a
 * filled card would make the timeline read as three sections instead of as one
 * sequence.
 */
export const FLOW_STYLES = [
  '.s110-flow { display: flex; flex-direction: column; box-sizing: border-box; width: 100%; max-width: 760px; margin: 0 auto; padding: 8px 20px 160px; font: 13px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif; color: inherit; }',
  // Sticky because a flow is read while scrolling: the day an event belongs to
  // must not be a fact you scrolled past.
  // Opaque on purpose: the day pill sits over the cards it separates, and a
  // translucent one let a card's text show through it. `opacity` was the wrong
  // lever here — it fades the background too — so the text carries the fade.
  '.s110-flow-day { position: sticky; top: 0; z-index: 2; align-self: center; margin: 14px 0 2px; padding: 3px 12px; border-radius: 999px; font-size: 11px; color: color-mix(in srgb, currentColor 50%, transparent); background: color-mix(in srgb, Canvas 97%, currentColor); }',
  '.s110-flow-item { margin-top: 16px; }',
  '.s110-flow-card { overflow: hidden; border: 1px solid color-mix(in srgb, currentColor 5%, transparent); border-radius: 20px; background: color-mix(in srgb, Canvas 96%, currentColor); }',
  '.s110-flow-item[data-kind="out"] .s110-flow-card { border-color: color-mix(in srgb, #2563eb 22%, transparent); }',
  '.s110-flow-item[data-kind="dispatch"] .s110-flow-card { border-color: color-mix(in srgb, #b45309 22%, transparent); }',
  // A message the gate never woke anything for keeps its place in the timeline
  // and gives up its weight instead of disappearing: "why did nothing answer
  // this" is answered by the card being here, faded.
  '.s110-flow-card[data-dim] { opacity: .6; }',
  '.s110-flow-head { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 12px 16px; font-size: 14px; line-height: 1.4; color: color-mix(in srgb, currentColor 55%, transparent); }',
  '.s110-flow-icon { display: grid; flex: none; place-items: center; width: 14px; height: 14px; }',
  '.s110-flow-title { flex: none; }',
  '.s110-flow-who { flex: none; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; color: color-mix(in srgb, currentColor 78%, transparent); }',
  '.s110-flow-where { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }',
  '.s110-flow-time { flex: none; font-size: 12px; opacity: .75; font-variant-numeric: tabular-nums; }',
  '.s110-flow-body { padding: 0 16px 13px; }',
  '.s110-flow-body[data-openable] { cursor: pointer; }',
  // Four lines is what a card can show without becoming a page; the rest is one
  // click away in a dialog, which is the same trade the Conversation tab makes.
  '.s110-flow-text { display: -webkit-box; margin: 0; overflow: hidden; font-size: 14px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; -webkit-line-clamp: 4; -webkit-box-orient: vertical; }',
  '.s110-flow-body[data-openable]:hover .s110-flow-text { opacity: .8; }',
  // The lead-up, inside the card it led up to. One line per message, sender and
  // clock at the edges so a column of them scans as a chat log — that is what it
  // is, and it must stay distinguishable from the trigger itself, which is the
  // only line in the card at full weight.
  '.s110-flow-context { display: grid; gap: 5px; margin-top: 10px; padding: 9px 11px; border-radius: 12px; background: color-mix(in srgb, currentColor 4%, transparent); }',
  '.s110-flow-contextline { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 12px; line-height: 1.5; }',
  '.s110-flow-contextwho { flex: none; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .55; }',
  '.s110-flow-contexttext { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .75; }',
  '.s110-flow-contextat { flex: none; font-size: 11px; opacity: .4; font-variant-numeric: tabular-nums; }',
  '.s110-flow-facts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 11px; }',
  '.s110-flow-fact { padding: 1px 8px; border-radius: 999px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 1.7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 320px; background: color-mix(in srgb, currentColor 6%, transparent); color: color-mix(in srgb, currentColor 62%, transparent); }',
  '.s110-flow-fact[data-tone="good"] { color: #15803d; }',
  '.s110-flow-fact[data-tone="warn"] { color: #b45309; }',
  '.s110-flow-fact[data-tone="bad"] { color: #b91c1c; }',
  '.s110-flow-fact[data-tone="dim"] { opacity: .72; }',
  '.s110-flow-empty { margin: 40px auto; font-size: 12px; opacity: .45; }',
  '.s110-flow-error { align-self: center; margin: 12px 0; font-size: 12px; color: #b91c1c; }',
  '.s110-flow-scrim { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 24px; background: color-mix(in srgb, Canvas 32%, transparent); backdrop-filter: blur(2px); }',
  '.s110-flow-dialog { display: flex; flex-direction: column; width: min(720px, 100%); max-height: min(70vh, 560px); overflow: hidden; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 16px; background: Canvas; box-shadow: 0 24px 64px color-mix(in srgb, currentColor 22%, transparent); }',
  '.s110-flow-dialoghead { display: flex; align-items: center; gap: 10px; padding: 13px 18px; border-bottom: 1px solid color-mix(in srgb, currentColor 10%, transparent); font-size: 13px; font-weight: 600; }',
  '.s110-flow-dialogclose { margin-left: auto; padding: 2px 8px; border: 0; border-radius: 8px; background: transparent; font: inherit; color: inherit; opacity: .45; cursor: pointer; }',
  '.s110-flow-dialogclose:hover { opacity: 1; background: color-mix(in srgb, currentColor 8%, transparent); }',
  '.s110-flow-dialogtext { margin: 0; padding: 16px 18px 20px; overflow: auto; font: 13px/1.7 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }',
].join('\n')
/**
 * The two cards this package draws inside the transcript, and the dialog they
 * open.
 *
 * The measurements are the shell's own — a 20px radius, a 16px inset header,
 * a fill one step off the page — because these cards sit in a row of the shell's
 * cards and a different shape would read as a different kind of thing. The two
 * named colours are one per card: blue for what left, amber for what arrived.
 */
export const CARD_STYLES = [
  '.s110-card { display: block; margin: 16px 0 0; font: 13px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif; color: inherit; }',
  '.s110-card-shell { overflow: hidden; border: 1px solid color-mix(in srgb, currentColor 5%, transparent); border-radius: 20px; background: color-mix(in srgb, Canvas 96%, currentColor); }',
  '.s110-card[data-kind="reply"] .s110-card-shell { border-color: color-mix(in srgb, #2563eb 22%, transparent); }',
  '.s110-card[data-kind="trigger"] .s110-card-shell { border-color: color-mix(in srgb, #b45309 18%, transparent); }',
  '.s110-card[data-kind="dispatch"] .s110-card-shell { border-color: color-mix(in srgb, #7c3aed 20%, transparent); }',
  '.s110-card-head { display: flex; box-sizing: border-box; align-items: center; gap: 10px; width: 100%; padding: 12px 16px; border: 0; background: transparent; font: inherit; font-size: 14px; line-height: 1.4; color: color-mix(in srgb, currentColor 55%, transparent); text-align: left; cursor: pointer; }',
  '.s110-card-head[data-static] { cursor: default; }',
  '.s110-card-icon { display: grid; flex: none; place-items: center; width: 14px; height: 14px; }',
  '.s110-card-title { flex: none; }',
  '.s110-card-where { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }',
  '.s110-card-time { flex: none; font-size: 12px; opacity: .75; font-variant-numeric: tabular-nums; }',
  '.s110-card-chevron { flex: none; transition: transform .15s ease; }',
  '.s110-card-chevron[data-open] { transform: rotate(180deg); }',
  '.s110-card-body { padding: 0 16px 13px; }',
  '.s110-card-text { display: -webkit-box; overflow: hidden; font-size: 14px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; -webkit-line-clamp: 4; -webkit-box-orient: vertical; }',
  '.s110-card-text[data-openable] { cursor: pointer; }',
  '.s110-card-text[data-openable]:hover { opacity: .82; }',
  '.s110-card-empty { font-size: 12px; opacity: .45; }',
  '.s110-card-quoted { display: flex; gap: 8px; min-width: 0; margin-bottom: 9px; padding: 8px 11px; border-left: 3px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 0 10px 10px 0; background: color-mix(in srgb, currentColor 4%, transparent); font-size: 12.5px; line-height: 1.5; }',
  '.s110-card-quotedwho { flex: none; opacity: .55; }',
  '.s110-card-quotedtext { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .75; }',
  // The lead-up inside the card it led up to: one line per message, sender and
  // clock at the edges, so a column of them scans as the chat log it is.
  '.s110-card-context { display: grid; gap: 5px; margin-top: 10px; padding: 9px 11px; border-radius: 12px; background: color-mix(in srgb, currentColor 4%, transparent); }',
  '.s110-card-contextline { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 12px; line-height: 1.5; }',
  '.s110-card-contextwho { flex: none; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .55; }',
  '.s110-card-contexttext { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .75; }',
  '.s110-card-contextat { flex: none; font-size: 11px; opacity: .4; font-variant-numeric: tabular-nums; }',
  // The line that woke the agent closes the lead-up: the column reads as one
  // conversation ending on the message being answered, not as a body followed by
  // an unrelated block of history.
  '.s110-card-contextline[data-self] { margin: 2px -4px -2px; padding: 6px 8px; border-radius: 9px; background: color-mix(in srgb, #b45309 10%, transparent); box-shadow: inset 3px 0 0 color-mix(in srgb, #d97706 62%, transparent); }',
  '.s110-card-contextline[data-self] .s110-card-contextwho { opacity: .8; font-weight: 600; }',
  '.s110-card-contextline[data-self] .s110-card-contexttext { display: -webkit-box; overflow: hidden; opacity: 1; white-space: pre-wrap; overflow-wrap: anywhere; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }',
  '.s110-card-contextline[data-self] .s110-card-contextat { opacity: .55; }',
  '.s110-card-contextline[data-openable] { cursor: pointer; }',
  '.s110-card-contextline[data-openable]:hover { opacity: .86; }',
  // The background a dispatch was given, set below the goal it belongs to: the
  // same grey step as a quoted message, because both are text someone else wrote.
  // Shown whole rather than clamped: it is the instruction the worker actually
  // got, and every clamp here cut the last line through the middle of the glyphs.
  '.s110-card-aside { display: block; margin-top: 8px; padding: 8px 11px; border-left: 3px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 0 10px 10px 0; background: color-mix(in srgb, currentColor 4%, transparent); font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; opacity: .72; }',
  '.s110-card-facts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 11px; }',
  '.s110-card-fact { max-width: 320px; overflow: hidden; padding: 1px 8px; border-radius: 999px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 1.7; white-space: nowrap; text-overflow: ellipsis; background: color-mix(in srgb, currentColor 6%, transparent); color: color-mix(in srgb, currentColor 62%, transparent); }',
  '.s110-card-fact[data-tone="good"] { color: #15803d; }',
  '.s110-card-fact[data-tone="warn"] { color: #b45309; }',
  '.s110-card-fact[data-tone="bad"] { color: #b91c1c; }',
  '.s110-card-fact[data-tone="dim"] { opacity: .72; }',
  '.s110-card-scrim { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 24px; background: color-mix(in srgb, Canvas 32%, transparent); backdrop-filter: blur(2px); }',
  '.s110-card-dialog { display: flex; flex-direction: column; width: min(720px, 100%); max-height: min(70vh, 560px); overflow: hidden; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 16px; background: Canvas; box-shadow: 0 24px 64px color-mix(in srgb, currentColor 22%, transparent); }',
  '.s110-card-dialoghead { display: flex; align-items: center; gap: 10px; padding: 13px 18px; border-bottom: 1px solid color-mix(in srgb, currentColor 10%, transparent); font-size: 13px; font-weight: 600; }',
  '.s110-card-dialogclose { margin-left: auto; padding: 2px 8px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; opacity: .45; cursor: pointer; }',
  '.s110-card-dialogclose:hover { opacity: 1; background: color-mix(in srgb, currentColor 8%, transparent); }',
  '.s110-card-dialogtext { margin: 0; padding: 16px 18px 20px; overflow: auto; font: 13px/1.7 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }',
].join('\n')
