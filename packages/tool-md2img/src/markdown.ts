/**
 * Markdown → one card's HTML, with nothing fetched at render time.
 *
 * A card is the only outbound shape for long content, so the renderer has to
 * cover what a real report uses: tables, nested lists, fenced code, math and
 * diagrams. Three libraries do that here — marked for the syntax, KaTeX for the
 * formulas, mermaid for the diagrams — and all of them are inlined into the
 * page, because the renderer screenshots a browser page with no network at all:
 *
 * - KaTeX renders to HTML at *parse* time, so the browser only ever deals with
 *   spans; its stylesheet and the handful of woff2 faces real text uses are
 *   embedded as base64.
 * - mermaid is a 5 MB bundle, so it is only embedded when the document actually
 *   contains a diagram, and the page demotes a diagram to a code block if the
 *   bundle fails rather than leaving a blank gap.
 * - Raw HTML in the markdown is escaped, not trusted: this is a chat answer, not
 *   a web page, and one stray tag must not repaint the card.
 *
 * @module @super110/tool-md2img/markdown
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { renderToString } from 'katex'
import { Marked } from 'marked'
import type { RendererObject, TokenizerAndRendererExtension, Tokens } from 'marked'

/** Escape text for HTML text nodes and attribute values. */
export function escapeHtml(text: string): string {
  return text
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&#39;')
}

const require_ = createRequire(import.meta.url)

/** The `dist` directory of an installed package: where the assets live. */
function distDir(specifier: string): string {
  return dirname(require_.resolve(specifier))
}

/** Assets are read once per process; a card costs kilobytes, not megabytes, to build. */
const assets = new Map<string, string>()

function readText(path: string): string | undefined {
  const cached = assets.get(path)
  if (cached !== undefined) return cached
  try {
    const text = readFileSync(path, 'utf8')
    assets.set(path, text)
    return text
  } catch {
    return undefined
  }
}

function readBase64(path: string): string | undefined {
  const key = 'base64:' + path
  const cached = assets.get(key)
  if (cached !== undefined) return cached
  try {
    const encoded = readFileSync(path).toString('base64')
    assets.set(key, encoded)
    return encoded
  } catch {
    return undefined
  }
}

/**
 * The KaTeX faces body text actually reaches. Anything missing from this list
 * (Fraktur, SansSerif) falls back to a system face: ugly for one symbol, never
 * an error, and it keeps the embedded payload under 200 KiB.
 */
const INLINED_FONT_FILES = [
  'KaTeX_Main-Regular.woff2',
  'KaTeX_Main-Bold.woff2',
  'KaTeX_Main-Italic.woff2',
  'KaTeX_Main-BoldItalic.woff2',
  'KaTeX_Math-Italic.woff2',
  'KaTeX_Math-BoldItalic.woff2',
  'KaTeX_AMS-Regular.woff2',
  'KaTeX_Caligraphic-Regular.woff2',
  'KaTeX_Script-Regular.woff2',
  'KaTeX_Size1-Regular.woff2',
  'KaTeX_Size2-Regular.woff2',
  'KaTeX_Size3-Regular.woff2',
  'KaTeX_Size4-Regular.woff2',
  'KaTeX_Typewriter-Regular.woff2',
]

/**
 * KaTeX's stylesheet with its `@font-face` blocks rewritten to embedded data.
 *
 * The upstream blocks point at relative `fonts/` paths, which a page built from
 * `setContent` cannot resolve — the browser would silently fall back to a
 * system font on every formula. Rebuilding the declared faces from the same CSS
 * keeps the family/style/weight mapping upstream's, so an upgrade needs no edit
 * here.
 */
function katexCss(): string {
  const css = readText(join(distDir('katex'), 'katex.min.css'))
  if (css === undefined) return ''
  const fontsDir = join(distDir('katex'), 'fonts')
  const faces: string[] = []
  for (const block of css.match(/@font-face\{[^}]*\}/g) ?? []) {
    const file = /\(fonts\/([^)]+)\)/.exec(block)?.[1]
    if (file === undefined || !INLINED_FONT_FILES.includes(file)) continue
    const data = readBase64(join(fontsDir, file))
    if (data === undefined) continue
    const family = /font-family:([^;}]+)/.exec(block)?.[1] ?? 'KaTeX_Main'
    const style = /font-style:([^;}]+)/.exec(block)?.[1] ?? 'normal'
    const weight = /font-weight:([^;}]+)/.exec(block)?.[1] ?? '400'
    faces.push(
      '@font-face{font-display:block;font-family:' +
        family +
        ';font-style:' +
        style +
        ';font-weight:' +
        weight +
        ';src:url(data:font/woff2;base64,' +
        data +
        ') format("woff2")}',
    )
  }
  return css.replace(/@font-face\{[^}]*\}/g, '') + faces.join('')
}

/** Protocols a card may carry. Anything else (javascript:, data:) loses its link. */
const SAFE_PROTOCOL = /^(?:https?:|mailto:)/i

/** KaTeX builds the span tree now; the browser never runs math at render time. */
function renderMath(tex: string, displayMode: boolean): string {
  const source = tex.trim()
  if (source === '') return ''
  try {
    return renderToString(source, {
      displayMode,
      output: 'html',
      throwOnError: false,
      strict: false,
      trust: false,
    })
  } catch {
    // Unparseable math is still information; show it as the text it was.
    return '<code class="math-source">' + escapeHtml(source) + '</code>'
  }
}

/** The text a token extension captured, if it captured one. */
function tokenText(token: Tokens.Generic): string {
  const text: unknown = token['text']
  return typeof text === 'string' ? text : ''
}

/** Inline math: `$...$`, refusing whitespace-adjacent dollars so prices stay text. */
const inlineMath = {
  name: 'inlineMath',
  level: 'inline',
  start(src: string): number | undefined {
    const index = src.indexOf('$')
    return index < 0 ? undefined : index
  },
  tokenizer(src: string): { type: string; raw: string; text: string } | undefined {
    const match = /^\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?![0-9])/.exec(src)
    if (match === null) return undefined
    return { type: 'inlineMath', raw: match[0], text: match[1] ?? '' }
  },
  renderer(token: Tokens.Generic): string {
    return renderMath(tokenText(token), false)
  },
} satisfies TokenizerAndRendererExtension

/** Display math: a `$$ ... $$` fence, on one line or across several. */
const blockMath = {
  name: 'blockMath',
  level: 'block',
  start(src: string): number | undefined {
    const index = src.search(/^\$\$/m)
    return index < 0 ? undefined : index
  },
  tokenizer(src: string): { type: string; raw: string; text: string } | undefined {
    const match = /^\$\$\n?([\s\S]*?)\n?\$\$[ \t]*(?:\n+|$)/.exec(src)
    if (match === null) return undefined
    return { type: 'blockMath', raw: match[0], text: match[1] ?? '' }
  },
  renderer(token: Tokens.Generic): string {
    return renderMath(tokenText(token), true)
  },
} satisfies TokenizerAndRendererExtension

const renderer: RendererObject = {
  /** Raw HTML is text. A card is generated output, not a document anyone vets. */
  html({ text }: Tokens.HTML | Tokens.Tag): string {
    return escapeHtml(text)
  },
  /** Images would open a network request; alt text is what the reader can use. */
  image({ text }: Tokens.Image): string {
    return text === '' ? '' : '<span class="img-alt">' + escapeHtml(text) + '</span>'
  },
  link({ href, text }: Tokens.Link): string {
    if (typeof href !== 'string' || !SAFE_PROTOCOL.test(href)) return text
    return '<a href="' + escapeHtml(href) + '">' + text + '</a>'
  },
  code({ text, lang }: Tokens.Code): string {
    const language = (lang ?? '').trim().split(/\s+/)[0] ?? ''
    if (language === 'mermaid') {
      // The source rides along in an attribute so a failed render can still fall
      // back to something readable instead of an empty box.
      const source = escapeHtml(text)
      return '<div class="mermaid" data-source="' + source + '">' + source + '</div>'
    }
    const attributes = language === '' ? ' data-lang=""' : ' data-lang="' + escapeHtml(language) + '"'
    const className = language === '' ? '' : ' class="language-' + escapeHtml(language) + '"'
    return '<pre' + attributes + '><code' + className + '>' + escapeHtml(text) + '</code></pre>'
  },
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer,
  extensions: [inlineMath, blockMath],
})

/**
 * Convert markdown into an HTML fragment for the card container.
 *
 * @param markdown - the source text.
 * @returns HTML ready to drop inside the card.
 */
export function markdownToHtml(markdown: string): string {
  const source = markdown.replace(/\r\n/g, '\n')
  const rendered = marked.parse(source)
  if (typeof rendered !== 'string') throw new Error('marked returned an async result')
  return rendered
}

/** The page shell: one card, one screenshot, no external request. */
const BASE_CSS = [
  ':root{color-scheme:light}',
  '*{box-sizing:border-box}',
  'body{margin:0;padding:32px;background:#f6f7f9}',
  '.card{background:#fff;border-radius:16px;padding:32px 36px;box-shadow:0 1px 3px rgba(16,24,40,.08),0 8px 24px rgba(16,24,40,.06);',
  'font:16px/1.75 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;color:#1f2329;overflow-wrap:break-word}',
  '.title{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#8a919e;margin-bottom:20px}',
  'h1,h2,h3,h4,h5,h6{line-height:1.35;margin:28px 0 12px;font-weight:650}',
  'h1{font-size:26px}h2{font-size:21px}h3{font-size:18px}h4{font-size:16px}h5,h6{font-size:15px;color:#4a5261}',
  'h1:first-child,h2:first-child,h3:first-child,h4:first-child{margin-top:0}',
  'p{margin:0 0 14px}',
  'ul,ol{margin:0 0 16px;padding-left:24px}',
  'li{margin:0 0 6px}',
  'li>ul,li>ol{margin:6px 0 0}',
  'li::marker{color:#8a919e}',
  'code{background:#f2f4f7;border-radius:5px;padding:1px 5px;font:.9em/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}',
  'pre{background:#1f2329;color:#e8eaed;border-radius:10px;padding:16px 18px;overflow:auto;margin:0 0 16px}',
  'pre code{background:none;color:inherit;padding:0;font-size:13px;line-height:1.6;white-space:pre}',
  'blockquote{margin:0 0 16px;padding:4px 0 4px 14px;border-left:3px solid #d6dae1;color:#4a5261}',
  'blockquote p:last-child{margin:0}',
  'a{color:#0b6bcb;text-decoration:none}',
  'strong{font-weight:650}',
  'del{color:#8a919e}',
  'hr{border:0;border-top:1px solid #e6e9ee;margin:22px 0}',
  'table{border-collapse:collapse;width:100%;margin:0 0 18px;font-size:15px;line-height:1.6}',
  'th,td{border:1px solid #e6e9ee;padding:8px 12px;text-align:left;vertical-align:top}',
  'thead th{background:#f6f7f9;font-weight:650;white-space:nowrap}',
  'tbody tr:nth-child(even){background:#fbfcfd}',
  '.img-alt{color:#8a919e}',
  '.katex{font-size:1.06em}',
  '.katex-display{margin:16px 0;overflow-x:auto;overflow-y:hidden}',
  '.math-source{color:#b42318}',
  '.mermaid:not(.rendered){white-space:pre-wrap;background:#f6f7f9;border-radius:10px;padding:16px 18px;',
  'font:13px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:#4a5261;overflow:auto}',
  '.mermaid svg{display:block;margin:16px auto;max-width:100%;height:auto}',
].join('')

/**
 * The inlined mermaid bundle plus the boot that renders it and, on any failure,
 * demotes the diagram back to the code block the author wrote.
 *
 * The boot publishes `data-mermaid` on `<html>` so the renderer can tell the
 * difference between "still drawing" and "never going to".
 */
const MERMAID_BOOT = [
  '<script>',
  '(function(){',
  'var root=document.documentElement;',
  'function demote(){',
  'var nodes=document.querySelectorAll(".mermaid");',
  'for(var i=0;i<nodes.length;i++){var node=nodes[i];',
  'var pre=document.createElement("pre");pre.className="mermaid-source";',
  'var code=document.createElement("code");',
  'code.textContent=node.getAttribute("data-source")||node.textContent||"";',
  'pre.appendChild(code);node.parentNode.replaceChild(pre,node);}',
  'root.setAttribute("data-mermaid","failed");',
  '}',
  'window.__md2imgDemote=demote;',
  'try{',
  'mermaid.initialize({startOnLoad:false,securityLevel:"strict",theme:"neutral",fontFamily:"inherit",',
  'suppressErrorRendering:true,flowchart:{htmlLabels:false,useMaxWidth:true},',
  'sequence:{useMaxWidth:true},gantt:{useMaxWidth:true}});',
  'Promise.resolve(mermaid.run({querySelector:".mermaid"})).then(function(){',
  'var nodes=document.querySelectorAll(".mermaid");',
  'for(var i=0;i<nodes.length;i++){nodes[i].classList.add("rendered");}',
  'root.setAttribute("data-mermaid","ok");',
  '}).catch(function(){demote();});',
  '}catch(error){demote();}',
  '})();',
  '</script>',
].join('')

/** Diagram support is 5 MB: it is embedded only for a document that asked for it. */
function mermaidScripts(): string {
  const bundle = readText(join(distDir('mermaid'), 'mermaid.min.js'))
  if (bundle === undefined) return ''
  // Escaping the closing tag keeps the bundle inside its <script> element even
  // if a string literal in it spells one out.
  return '<script>' + bundle.split('</script').join('<\\/script') + '</script>' + MERMAID_BOOT
}

/**
 * Wrap a fragment in the card page.
 *
 * @param fragment - HTML from {@link markdownToHtml}.
 * @param title - optional small heading above the content.
 * @returns a complete HTML document.
 */
export function pageHtml(fragment: string, title = ''): string {
  const hasMath = fragment.includes('class="katex')
  const scripts = fragment.includes('class="mermaid"') ? mermaidScripts() : ''
  return [
    '<!doctype html><html' + (scripts === '' ? '' : ' data-mermaid="pending"') + '><head><meta charset="utf-8">',
    '<style>' + BASE_CSS + '</style>',
    hasMath ? '<style>' + katexCss() + '</style>' : '',
    '</head><body><div class="card">',
    title === '' ? '' : '<div class="title">' + escapeHtml(title) + '</div>',
    fragment,
    '</div>',
    scripts,
    '</body></html>',
  ].join('')
}
