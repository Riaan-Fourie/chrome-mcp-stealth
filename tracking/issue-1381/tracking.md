# Issue #1381: Screenshots at screen size by default

L5 under the Jarvis L4 #1380 (parent #775). First of three L5s that change `index.js`: #1381, then #1382, then #1383, merged into `main` one at a time. Branch `feat/1381-screenshot-css-size`, cut from `origin/main` at `58625f0`. Draft PR into `main`; the builder never merges. Serves L4 check W1: a default `chrome_screenshot` reaches the model at CSS size, and `detail: "high"` gives device pixels. The owner chose this default on 9 Dec 2026.

## 1. Scope pins
1. Behaviour: `chrome_screenshot` with no `detail` returns a PNG at CSS pixels. A new optional `detail: "high"` returns device pixels, the size a shot has today. `fullPage` works with both. This default is the one change allowed to a call that passes no new argument (L4 global constraint 2).
2. Mechanism. The issue body says to call `page.screenshot({ scale: "css" })`. That alone does not give CSS size in this server. Playwright 1.58.2 divides by the context's own `deviceScaleFactor` option (`node_modules/playwright-core/lib/server/chromium/crPage.js`, `takeScreenshot`). The default context of a `connectOverCDP` connection has no such option, so `scale: "css"` changes nothing. Probe on 9 Dec 2026, throwaway headless Chromium (headless shell 1248), device pixel ratio 2, window 800x600, page that does not scroll:
   - `page.screenshot()` default, `{ scale: "css" }` and `{ scale: "device" }`, and `fullPage`: all 1600x1200.
   - A CDP session on the same page, `Page.captureScreenshot` with `clip: { x: 0, y: 0, width: 800, height: 600, scale: 1 / devicePixelRatio }`: 800x600. With `scale: 1`: 1600x1200.
   - On a scrolling page, `clip` from `Page.getLayoutMetrics` (`cssContentSize`) with `captureBeyondViewport: true`: 785x2429 at `scale: 1 / devicePixelRatio`, 1570x4858 at `scale: 1`.
   The criteria below bind the outcome (image size), not the mechanism. The tested candidate is `Page.captureScreenshot` with `clip.scale`. `Emulation.setDeviceMetricsOverride` is not a candidate: it changes the page's own layout and ratio. Finding 2.3 note 2 in the research file named the clip route as untested; this probe is its test.
3. The CDP session for a shot is opened on the session's current page, never on the first page target in the browser, and is detached in every outcome, including a failed capture. A capture failure is thrown, never turned into an empty or blank image. These two are for the code review, and criterion 7 tests the first.
4. Evidence screenshots are out of scope: `wcap.py` (the witness skill's capture script) is not in this repo and is not touched (L4 global constraint 4).
5. Never restart or kill a running chrome-stealth server or Chrome (L4 global constraint 3). Tests launch their own throwaway headless Chromium on its own profile and a free port, and stop only what they started. New sessions pick up the change after merge.
6. The repo is public (L4 global constraint 5): no client names, secrets, account data or personal paths in code, tests, fixtures, docs or commit text. Test pages are served from 127.0.0.1.
7. Docs before code: README tools table, ARCHITECTURE tools table, ADR `docs/adr/0006-screenshots-at-css-size-by-default.md` (Title, Status, Context, Decision, Consequences: the default flip, why `scale: "css"` alone was not used, the probe), and a `PROGRESS.md` bullet. If 0006 is taken after merging `origin/main`, use the next free number.
8. Shared files with #1382 and #1383: `index.js` (the `tools` array entries for navigate, snapshot, screenshot and click sit next to each other, so hunks can collide), `README.md`, `ARCHITECTURE.md`, `PROGRESS.md`. This L5 changes `test/fixtures/browser.js` only to give `startBrowser` an optional device scale factor (default unchanged). Its test pages live in its own test file, not in `startSite`'s switch. Merge order is a conflict rule, not a feature dependency: each later branch merges `origin/main` before its build.
9. Not in this L5: JPEG, a long-edge cap, `chrome_snapshot`, waits, any change to `chrome_evaluate`.
10. Folded from the observation log (`jsys context chrome-stealth`, read 9 Dec 2026): 16 Sep, a screenshot can silently capture the wrong tab (criterion 7); 17 Nov, a merge is live only in sessions started after it, so no test or witness may rely on a running server (pin 5); 20 Sep, port 9222 has no contention control, so tests use their own browser (pin 5); 17 Nov, tabs the server opens are background tabs, so see the witness hint below.

Witness hint for the L4 (not a criterion here): the live W1 check should screenshot a tab the server opened (`chrome_navigate` with no tab, or `chrome_tabs new`), because those are background tabs, and a capture of a hidden tab is the case a headless test cannot show.

## 2. Pass 0: prerequisites
1. Node 22 or later. `npm ci` ran in the worktree and `patch-package` applied `patches/playwright-core+1.58.2.patch`.
2. A headless Chromium: `CHROME_BIN` in CI, the Playwright cache (`chromium_headless_shell-*`) on the Mac. Never the Chrome on port 9222.
3. The suite runs as `CDP_ENDPOINT=http://127.0.0.1:9 npm test`.
4. This is the first of the three: nothing to merge first. The builder still runs `git merge origin/main` before the build and re-reads `jsys context chrome-stealth` (L4 global constraint 1).
5. Shorthand used below:
   - Browser R2: a throwaway headless Chromium started with `--force-device-scale-factor=2 --window-size=800,600`, on its own temporary profile and a free port. Browser R1: the same with the default ratio of 1.
   - Server: the server's own functions in the test process, one session over an in-memory MCP transport (as `test/tab-owners.test.js` does), pointed at the throwaway browser with `CDP_ENDPOINT`.
   - Site: a local HTTP server on 127.0.0.1 answering to `*.test` names, with its pages defined in the new test file.
   - PNG size: read from the PNG's IHDR chunk (width at byte 16, height at byte 20, both big-endian) after base64-decoding the image item.
   - The new tests live in `test/screenshot-scale.test.js`.

## 3. Acceptance criteria

Pass 1: the default is CSS size
1. **Given Browser R2 and a page that fits the window and does not scroll, when `chrome_screenshot` is called with no arguments, then the image is as wide and as high as the page's `innerWidth` and `innerHeight`.**
   - And this holds in fast mode and in stealth mode.
   - Testability: false if the PNG's width or height differs from `innerWidth` or `innerHeight` by more than 1 pixel, in either mode (a device-pixel image of 1600x1200 fails it). Witnessed in `test/screenshot-scale.test.js`, which compares the PNG size with the numbers the page reports to the test. Fixtures: a page with fixed-size content and `overflow: hidden` on the root element. Environment: Browser R2, Server, Site. Setup: `chrome_navigate` to the page, then the call; the mode is set with `chrome_set_mode`. Derived from: #1381 scope and test; L4 W1; findings-browser 2.3 (CSS pixels row).
2. **Given Browser R2 and a page taller than the window, when `chrome_screenshot` is called with `fullPage: true` and no `detail`, then the image is the page's CSS width and its full CSS height.**
   - Testability: false if the PNG's width differs from `document.documentElement.scrollWidth`, or its height from `scrollHeight`, by more than 2 pixels. Witnessed in `test/screenshot-scale.test.js`. Fixtures: a page about 2,400 CSS pixels tall that scrolls. Environment: Browser R2, Server, Site. Setup: as criterion 1. Derived from: #1381 scope ("`fullPage` still works with both").
3. **Given Browser R1 (ratio 1), when `chrome_screenshot` is called with no `detail` and with `detail: "high"`, then both images have the same size, equal to `innerWidth` by `innerHeight`.**
   - Testability: false if either call fails, or the two sizes differ, or either differs from the page's `innerWidth` by `innerHeight` by more than 1 pixel (a halved or doubled image fails it). Witnessed in `test/screenshot-scale.test.js`. Fixtures: the page of criterion 1. Environment: Browser R1, Server, Site. Setup: none. Derived from: #1381 scope (device pixels equal CSS pixels at ratio 1); input that can fail: a divide by the wrong ratio.

Pass 2: `detail: "high"` gives device pixels
4. **Given Browser R2 and the page of criterion 1, when `chrome_screenshot` is called with `detail: "high"`, then the image is twice as wide and twice as high as the page's `innerWidth` and `innerHeight`.**
   - Testability: false if the PNG's width or height differs from 2 x `innerWidth` or 2 x `innerHeight` by more than 2 pixels. Witnessed in `test/screenshot-scale.test.js`. Fixtures: as criterion 1. Environment: Browser R2, Server, Site. Setup: none. Derived from: #1381 scope and test (about 3420x1970 for a 1710x985 window).
5. **Given Browser R2 and the tall page of criterion 2, when `chrome_screenshot` is called with `detail: "high"` and `fullPage: true`, then the image covers the same page area as the default full-page image, at twice the size.**
   - Testability: false if its width or height differs from 2 x the default full-page image's width or height by more than 2 pixels (two different capture routes with different scrollbar handling fail it). Witnessed in `test/screenshot-scale.test.js`, which takes both shots on the same page state. Fixtures: as criterion 2. Environment: Browser R2, Server, Site. Setup: none. Derived from: #1381 scope ("`fullPage` still works with both").
6. **Given a `detail` value that is not exactly `"high"` (`"low"`, `"HIGH"`, an empty string, the number 1), when `chrome_screenshot` is called, then it returns an error result that names `detail` and `"high"`, and no image.**
   - Testability: false if any of the four values returns an image item or a result that is not flagged as an error, or if the error text does not name `detail`. Witnessed in `test/screenshot-scale.test.js`. Fixtures: the page of criterion 1. Environment: Browser R2, Server, Site. Setup: none. Derived from: the rule to let failures surface; the low-level server does not validate arguments against `inputSchema`, so the handler must. This is a reading: the issue names only `"high"`.

Pass 3: what stays the same
7. **Given a browser with two tabs whose pages have different heights, when `chrome_screenshot` is called with `fullPage: true`, with and without `detail: "high"`, then the image is of the session's current tab, whichever tab comes first in the browser's page list.**
   - Testability: false if the image height matches the other tab's page height. Witnessed in `test/screenshot-scale.test.js`, run twice: the session's tab tall and an unowned tab short, then the session's tab short and the unowned tab tall. Fixtures: two pages of clearly different height (about 3,000 and 1,000 CSS pixels). Environment: Browser R2, Server, Site. Setup: the unowned tab is opened over the browser's own `/json/new` endpoint before the session navigates. Derived from: the observation log of 16 Sep (a capture of the wrong tab); scope pin 3.
8. **Given a call with no `detail`, when it returns, then the result has the same shape as today: one `image` item with mime type `image/png` whose data is a base64 PNG, and no other item on a page that is not on a sensitive domain.**
   - Testability: false if there is more than one item, the type or mime type differs, or the decoded data does not start with the 8-byte PNG signature. Witnessed in `test/screenshot-scale.test.js`. Fixtures: the page of criterion 1. Environment: Browser R2, Server, Site. Setup: none. Derived from: global constraint 2 (a call without new arguments behaves as today); `index.js` `chrome_screenshot`.
9. **Given `tools/list`, when the entry for `chrome_screenshot` is read, then `fullPage` is unchanged, `detail` is an optional string that allows only `"high"`, and the description says the default is screen (CSS pixel) size and when to use `detail: "high"`.**
   - Testability: false if `fullPage` is missing or changed (boolean, default false), if `detail` is missing, is in `required`, or allows a value other than `"high"`, or if the description does not contain `detail`, `"high"` and the words small print or small text. Witnessed in `test/screenshot-scale.test.js` through the MCP client's `listTools`. Fixtures: none. Environment: Server (no browser needed). Setup: none. Derived from: #1381 scope ("The tool description says when to use `detail: "high"` (small print)").

Pass 4: proof, docs and hygiene
10. **Given the new tests, when they run against the unchanged `index.js` of `origin/main`, then criteria 1, 2, 5, 6 and 9 fail.**
    - Testability: false if any of those tests passes on the old code (a test that cannot fail proves nothing). Criteria 3, 4, 7 and 8 may pass on the old code: the old default is device size, which equals `detail: "high"` and equals CSS size at ratio 1. Witnessed in the builder's artifact `tracking/issue-1381/artifacts/old-code-run.txt`, which holds the failing output of the new test file run against `git show origin/main:index.js`. Fixtures: none. Environment: Browser R2. Setup: a copy of the old `index.js` run in a scratch worktree, never the main checkout. Derived from: the rule that a test must be able to fail.
11. **Given the whole suite, when `CDP_ENDPOINT=http://127.0.0.1:9 npm test` runs on the branch, then it passes, and the CI run on the draft PR is green.**
    - Testability: false if any test fails or the PR's CI check is red. Witnessed in the PR's CI run and the builder's artifact. Fixtures: none. Environment: the Mac, then CI with `CHROME_BIN`. Setup: none. Derived from: `.github/workflows` CI; `package.json` `test` script.
12. **Given the diff against `origin/main`, then `README.md` and `ARCHITECTURE.md` describe the new default and `detail: "high"`, `docs/adr/0006-...md` exists with Title, Status, Context, Decision and Consequences, and `PROGRESS.md` has a bullet for #1381.**
    - Testability: false if any of the four is missing, or the ADR omits why `scale: "css"` alone was not used. Witnessed by reading the PR diff. Fixtures: none. Environment: the diff. Setup: none. Derived from: the sub-repo rules for ADRs and `PROGRESS.md`; scope pin 7.
13. **Given the diff and the commit messages, then `package.json`, `package-lock.json` and `patches/` are unchanged, and no client name, secret, account data or personal path appears.**
    - Testability: false if a dependency was added (for example an image library to resize), if `patches/` changed, or if `git diff origin/main...HEAD` or `git log origin/main..HEAD` shows a client or company name, a token, an account id, or a path that starts with `/Users/` or `/home/`. Witnessed by `git diff origin/main...HEAD -- package.json package-lock.json patches` (empty) and a grep of the diff and log for those paths. Fixtures: none. Environment: the diff. Setup: none. Derived from: L4 global constraint 5; scope pin 2 (the route needs no new dependency).

## 4. Source list
1. Issue #1381 body, Scope and Test (the Jarvis tracker).
2. L4 #1380 body and its `## L4 plan` comment: witness W1, build order, global constraints 1 to 5.
3. Jarvis `docs/research/775-usage-2026-12/findings-browser.md`, finding 1 and sections 2.1 to 2.3.
4. `index.js` `chrome_screenshot` (the `case` and the `tools` entry), `node_modules/playwright-core/lib/server/chromium/crPage.js` (`takeScreenshot`), and the 9 Dec 2026 probe in scope pin 2.
5. The observation log for Chrome Stealth (`jsys context chrome-stealth`), entries of 16 Sep, 20 Sep, 17 Nov and 3 Dec 2026.
6. `test/fixtures/browser.js` and `test/tab-owners.test.js` for how tests start their own browser and server.
7. Criteria 6 and 10 come from the persona's rules, not from the issue text; criterion 6 is a reading.
