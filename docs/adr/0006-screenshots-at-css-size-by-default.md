# 0006 - Screenshots are at screen size by default

**Status:** accepted (Jarvis #1381, under L4 #1380).

## Context

`chrome_screenshot` returned device pixels. On a Retina screen the page ratio is 2, so a 1710x985 window gave a
3420x1970 image: four times the pixels of what the page measures in CSS pixels. Most shots are taken to see the
layout or find a button, and do not need that.

The first idea was `page.screenshot({ scale: "css" })`. It does nothing in this server. Playwright 1.58.2 builds
the capture in `takeScreenshot` (`playwright-core/lib/server/chromium/crPage.js`) and divides the clip scale by
`this._browserContext._options.deviceScaleFactor || 1`. That option is set only when Playwright makes the context
itself. The default context of a `connectOverCDP` connection has none, so the divisor is always 1.

Probe, 9 Dec 2026, a throwaway headless Chromium with page ratio 2 and an 800x600 window, on a page that does not
scroll:

- `page.screenshot()` with no option, with `scale: "css"`, with `scale: "device"`, and with `fullPage`: all
  1600x1200.
- `Page.captureScreenshot` through a CDP session on the same page, with `clip` `{ x: 0, y: 0, width: 800,
  height: 600, scale: 1 / devicePixelRatio }`: 800x600. With `scale: 1`: 1600x1200.
- On a page that scrolls, a clip taken from `Page.getLayoutMetrics` (`cssContentSize`) with
  `captureBeyondViewport: true`: 785x2429 at `scale: 1 / devicePixelRatio`, and 1570x4858 at `scale: 1`.

## Decision

- **The default is CSS size.** `chrome_screenshot` with no `detail` returns a PNG as wide and as high as the
  page's `innerWidth` and `innerHeight`, or, with `fullPage: true`, as wide and as high as the whole page in CSS
  pixels.
- **`detail: "high"` gives device pixels**, the size a shot had before this change. `fullPage` works with both.
  `detail` is optional. Any value other than the string `"high"` is an error that names `detail` and `"high"`,
  because the MCP server does not check arguments against `inputSchema`, and a typo must not quietly give the
  wrong size. The tool description says the default is screen size and that `detail: "high"` is for small print.
- **One route for both sizes:** `Page.captureScreenshot` through a CDP session opened on the session's current
  page (`page.context().newCDPSession(page)`), never on "the first page" in the browser. The clip is the viewport
  at its scroll offset, or the whole content with `captureBeyondViewport` when the page does not fit. Only the
  clip scale differs: `1 / devicePixelRatio` for the default, `1` for `high`. Both sizes cover the same area by
  construction. The session is detached whatever the outcome, and a failed or empty capture is thrown, never
  returned as an image. A capture that takes more than 30 seconds fails, as Playwright's own screenshot did.
- **The page ratio and the window size are read in an isolated world, never in the page's own.** A page can
  redefine `window.devicePixelRatio`, `innerWidth`, `innerHeight` and `document.fonts` in its own world (found in
  review: a ratio of 0.001 would become a clip scale of 1000). The capture makes an isolated world on the page's
  main frame (`Page.createIsolatedWorld`, no universal access) and reads the three numbers there with
  `Runtime.evaluate`, after `document.fonts.ready`. The page's scripts cannot reach that world. The same numbers as
  before are read, so the sizes do not change. A result that is not a finite ratio above 0 and a width and height
  above 0 is thrown as an error. Playwright's own screenshot reads the window size and `document.fonts.ready` in its isolated "utility" world for the same reason (`playwright-core/lib/server/screenshotter.js`).
- **Why not `Page.getLayoutMetrics` alone:** it is not page-controlled, but it has no device pixel ratio (its
  `zoom` is 1 at ratio 2, measured), and its CSS viewport leaves out the scrollbar (785 wide where `innerWidth`
  is 800), so the default shot would change size on a page that scrolls. It still gives the scroll offset, the
  pinch zoom and the content size, as before.
- **Not used: `scale: "css"`** (does nothing here, see Context) and **`Emulation.setDeviceMetricsOverride`**
  (changes the page's own layout and ratio).
- **Not kept from Playwright's route:** it hid the text caret with a style it put into the page and removed
  again. The CDP route does not change the page. It still waits for `document.fonts.ready`, as Playwright did.

## Consequences

- A call that passes no new argument now returns a smaller image. That is the one change allowed to such a call.
  A caller that must read small print asks for `detail: "high"`.
- Browser zoom other than 100% is not handled and not tested: the page's ratio includes the zoom, so the image
  size may then differ from `innerWidth` and `innerHeight`.
- In headless Chrome with classic scrollbars, any capture with `captureBeyondViewport` hides the page's scrollbar
  until the next navigation (found in the probe; Playwright's route does the same). Two full-page shots in a row
  can differ by the scrollbar width. This was not checked in headed Chrome. The tests read the page's size right
  before each shot, and check that it did not change between two shots they compare.
- Running servers keep the old behaviour. A session started after the merge has the new one.
- `chrome_snapshot`, waits, JPEG and a long-edge cap are separate work (Jarvis #1382 and #1383).
