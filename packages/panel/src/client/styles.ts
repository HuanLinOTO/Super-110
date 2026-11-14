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
  '.s110-col[data-narrow] { max-width: 560px; }',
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
 * The message feed's own stylesheet, injected by the feed and by nothing else.
 *
 * A chat transpose is the whole design: what came in sits left and reads as
 * somebody else's, what went out sits right and reads as hers. That is the one
 * convention every messaging client already taught the reader, and it makes
 * "did anything answer this" answerable without a single label. A timeline with
 * a centre rail would have said the same thing with more pixels and a legend.
 *
 * Colour still comes from `Canvas` and `currentColor` so both themes work; the
 * one named colour marks the outbound side, which is the side a person is here
 * to check.
 */
export const MESSAGES_STYLES = [
  // No height and no overflow of its own: the shell already wraps a View in a
  // scrolling body, and a second scroller here would both fight it and break the
  // sticky day headers (a sticky child binds to the nearest scrolling ancestor,
  // which would be this element — one that never scrolls).
  //
  // The bottom padding clears the composer card the shell floats over the tail
  // of every View; without it the newest message is the one nobody can read.
  '.s110-feed { display: flex; flex-direction: column; box-sizing: border-box; padding: 6px 20px 160px; font: 13px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif; color: inherit; }',
  // Sticky because a feed is read while scrolling: the day a message belongs to
  // must not be a fact you scrolled past.
  '.s110-feed-day { position: sticky; top: 0; z-index: 1; align-self: center; flex: none; margin: 14px 0 6px; padding: 3px 12px; border-radius: 999px; font-size: 11px; opacity: .5; background: color-mix(in srgb, Canvas 90%, currentColor); }',
  '.s110-feed-row { display: flex; flex: none; flex-direction: column; gap: 4px; max-width: min(640px, 88%); padding: 5px 0; }',
  '.s110-feed-row[data-dir="in"] { align-self: flex-start; align-items: flex-start; }',
  '.s110-feed-row[data-dir="out"] { align-self: flex-end; align-items: flex-end; }',
  '.s110-feed-meta { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 11px; line-height: 1.3; opacity: .5; font-variant-numeric: tabular-nums; }',
  '.s110-feed-who { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.s110-feed-bubble { padding: 8px 12px; border-radius: 13px; font-size: 13px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }',
  '.s110-feed-row[data-dir="in"] .s110-feed-bubble { border: 1px solid color-mix(in srgb, currentColor 13%, transparent); border-bottom-left-radius: 4px; background: Canvas; }',
  '.s110-feed-row[data-dir="out"] .s110-feed-bubble { border: 1px solid color-mix(in srgb, #2563eb 26%, transparent); border-bottom-right-radius: 4px; background: color-mix(in srgb, #2563eb 9%, Canvas); }',
  // A message the gate never woke anything for keeps its place in the timeline
  // and gives up its weight instead of disappearing: the question "why did
  // nothing answer this" is answered by the row being here, faded and dashed.
  '.s110-feed-row[data-muted] .s110-feed-bubble { border-style: dashed; background: color-mix(in srgb, currentColor 4%, transparent); opacity: .5; }',
  '.s110-feed-row[data-failed] .s110-feed-bubble { border-color: color-mix(in srgb, #b91c1c 45%, transparent); background: color-mix(in srgb, #b91c1c 8%, Canvas); }',
  '.s110-feed-tag { flex: none; padding: 0 7px; border-radius: 999px; font-size: 10.5px; line-height: 1.6; letter-spacing: .02em; white-space: nowrap; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); }',
  '.s110-feed-tag[data-kind="warn"] { color: #b45309; border-color: color-mix(in srgb, #b45309 34%, transparent); }',
  '.s110-feed-tag[data-kind="bad"] { color: #b91c1c; border-color: color-mix(in srgb, #b91c1c 34%, transparent); }',
  '.s110-feed-row[data-dir="in"] .s110-feed-bubble:empty, .s110-feed-row[data-dir="out"] .s110-feed-bubble:empty { display: none; }',
  '.s110-feed-empty { margin: 40px auto; font-size: 12px; opacity: .45; }',
  '.s110-feed-error { flex: none; align-self: center; margin: 8px 0; font-size: 12px; color: #b91c1c; }',
].join('\n')
