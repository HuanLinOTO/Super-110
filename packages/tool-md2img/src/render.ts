/**
 * HTML → PNG via Playwright's Chromium.
 *
 * Playwright is an optional peer: it is already in the harness dependency tree
 * for the browser tools, so using it adds no install weight, but a deployment
 * without it must still load this plugin and get a clear error from the tool
 * rather than a crash at mount time. Hence the lazy import.
 *
 * Nothing here reaches the network: math is already HTML by the time the page is
 * set, and the diagram bundle is inlined. What is left is *waiting* — for the
 * embedded fonts, and for a diagram that draws itself on load.
 *
 * @module @super110/tool-md2img/render
 */

export interface RenderOptions {
  readonly width: number
  /** Device pixel ratio; 2 keeps text crisp when a chat client downscales. */
  readonly scale: number
  readonly timeoutMs: number
}

/** Injected in tests; the default drives a real browser. */
export type HtmlRenderer = (html: string, options: RenderOptions) => Promise<Uint8Array>

/**
 * A diagram that has not drawn by now is turned back into a code block. Slow is
 * survivable, blank is not, and the alternative — failing the whole card — costs
 * the reader the entire answer.
 */
const DIAGRAM_TIMEOUT_MS = 8_000

/** The subset of Playwright's API this module touches. */
interface BrowserLike {
  newPage(): Promise<PageLike>
  close(): Promise<void>
}
interface PageLike {
  setViewportSize(size: { width: number; height: number }): Promise<void>
  setContent(html: string, options?: { waitUntil?: string }): Promise<void>
  /** Expressions are passed as source text so they run in the page, not here. */
  evaluate(expression: string): Promise<unknown>
  waitForFunction(expression: string, options?: { timeout?: number; polling?: number }): Promise<unknown>
  screenshot(options: { fullPage?: boolean; type?: string }): Promise<Uint8Array>
  close(): Promise<void>
}
interface ChromiumLike {
  launch(options?: Record<string, unknown>): Promise<BrowserLike>
}

/**
 * Wait for the embedded fonts and for one painted frame.
 *
 * KaTeX faces are data URIs, so they arrive asynchronously even though no
 * request leaves the process; screenshotting early renders formulas in a
 * fallback face at the wrong metrics.
 */
async function settle(page: PageLike): Promise<void> {
  await page
    .evaluate(
      'new Promise(function(resolve){' +
        'var done=function(){requestAnimationFrame(function(){requestAnimationFrame(function(){resolve(true)})})};' +
        'if(document.fonts&&document.fonts.ready){document.fonts.ready.then(done).catch(done)}else{done()}})',
    )
    .catch(() => undefined)
}

/**
 * Let an inlined mermaid diagram finish drawing, demoting it to its source when
 * it does not. The page announces itself through `data-mermaid` on `<html>`.
 */
async function settleDiagrams(page: PageLike): Promise<void> {
  const state = await page.evaluate('document.documentElement.getAttribute("data-mermaid")').catch(() => undefined)
  if (state !== 'pending') return
  try {
    await page.waitForFunction('document.documentElement.getAttribute("data-mermaid") !== "pending"', {
      timeout: DIAGRAM_TIMEOUT_MS,
      polling: 100,
    })
  } catch {
    await page.evaluate('window.__md2imgDemote ? window.__md2imgDemote() : undefined').catch(() => undefined)
  }
  // Either path changes layout, so take the frame after it.
  await settle(page)
}

/** Render one page and screenshot it as a PNG. */
export const playwrightRenderer: HtmlRenderer = async (html, options) => {
  const moduleName = 'playwright'
  let chromium: ChromiumLike
  try {
    const playwright = (await import(/* @vite-ignore */ moduleName)) as { chromium?: ChromiumLike }
    if (playwright.chromium === undefined) throw new Error('playwright did not export chromium')
    chromium = playwright.chromium
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      'md2img needs Playwright. Install it with `pnpm add playwright` and run `npx playwright install chromium`. (' +
        detail +
        ')',
    )
  }

  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  try {
    const page = await browser.newPage()
    await page.setViewportSize({ width: options.width, height: 900 })
    await page.setContent(html, { waitUntil: 'load' })
    await settle(page)
    await settleDiagrams(page)
    const bytes = await page.screenshot({ fullPage: true, type: 'png' })
    await page.close()
    return bytes
  } finally {
    await browser.close().catch(() => undefined)
  }
}
