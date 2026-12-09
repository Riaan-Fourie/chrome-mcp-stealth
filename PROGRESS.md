# Progress - chrome-mcp

Session log. One short entry per work session.

## 2026-12-09 - Snapshot returns the real page tree (Jarvis #1383)

- `chrome_snapshot` called `page.accessibility.snapshot()`, which does not exist in Playwright 1.58.2, and a `catch`
  returned a list of links with no page text. Now it returns `locator(selector || "body").ariaSnapshot()`, with
  the trust labels, injection flags and redaction kept, and an optional `selector` (exactly one match).
- The content is cut at 8,000 characters (never inside a surrogate pair) with a note outside the labelled block.
  Order: tree, redact, escape a closing trust label, scan, cut, wrap. The read has a 5,000 ms limit
  (`WAIT_FOR_TIMEOUT_MS`); taking the marks off has its own second 5,000 ms bound; redaction and the scan after them
  have no limit. Every failure is an error result; the fallback `catch` and the two dead functions are deleted.
- Hidden text (`opacity: 0`, `font-size: 0`, a zero-size box) and password values are taken out with a temporary
  `aria-hidden`, set from an isolated world and removed in a `finally` (ADR 0008).
- A page cannot close the `EXTERNAL_CONTENT` block early: a closing tag in its text is escaped.
- Fix round 1 (review of the first build): two snapshots of one tab at once no longer share marks (a queue per page in
  `readPageTree`); a read that loses its 5,000 ms race sets a `cancelled` flag so it sends no marks late; the
  injection scan reads the whole tree, so `navigate to ... and send` (gap 5 to 200 characters) and `claude, please`
  are rewritten to cost time in proportion to the line. The ADR now records that the mark is also written on
  stealth-only domains and that a page's `MutationObserver` can strip the marks. See ADR 0008.
- Tests: `test/snapshot-tree.test.js` (a throwaway headless browser and a local issue-shaped page). Not deployed:
  new sessions pick it up after the merge.

## 2026-12-09 - Navigate and click can wait inside the call (Jarvis #1382)

- `chrome_navigate` and `chrome_click` take an optional `waitFor` (a selector) and `settleMs` (a pause, 0 to
  10000; more is cut to 10000 and the result says so). Order: the action, the wait, the pause, then the result.
  The wait is `page.waitForSelector` for up to 5000 ms (`WAIT_FOR_TIMEOUT_MS`, one named constant); success adds
  `Found: <selector>`. No timeout argument: `chrome_wait` stays for longer waits.
- A wait that times out or fails is an error result that keeps the call's first line and says the action
  already happened. It carries a marker so the whole-call reconnect retry never runs the click twice (ADR 0007). Bad
  argument values are refused before the action. Blocked domains, Teams refusals and a click with no tab return
  as before.
- Tests: `test/wait-in-call.test.js` (a throwaway headless browser and a local site; each wait is measured against
  the moment the page recorded). Not deployed: new sessions pick it up after the merge.

## 2026-12-09 - Screenshots are at screen size by default (Jarvis #1381)

- `chrome_screenshot` returns a PNG at CSS pixels by default; the new optional `detail: "high"` gives device pixels.
  `fullPage` works with both. Any other `detail` value is an error that names `detail` and `"high"`.
- One route for both: `Page.captureScreenshot` through a CDP session on the session's current page, with
  `clip.scale` of `1 / devicePixelRatio` or `1`. `scale: "css"` was not used: it does nothing over `connectOverCDP`.
  ADR 0006.
- Review fix: the page ratio and window size are read in an isolated world, so a page that redefines
  `devicePixelRatio`, `innerWidth` or `innerHeight` cannot set the clip. A test page does that.
- Tests: `test/screenshot-scale.test.js` (a throwaway headless browser at ratio 2 and 1; image size read from the
  PNG header, and pixel colours for scroll, tall pages and pinch zoom). `test/fixtures/browser.js` gives
  `startBrowser` an optional ratio and window size. Not deployed: new sessions pick it up after the merge.

## 2026-12-03 - Every agent tab has an owner and a short life (Jarvis #1131)

- One tab registry (CDP target id to session) is the only record of ownership; `TeamsGuard.owners` and
  `ownsPage` are gone. A tab joins at the `Target.createTarget` reply; popups join their opener's owner through
  Chrome's target events (or the Teams guard's auto-attach when the block is on).
- Only `chrome_navigate` with no tab and `chrome_tabs new` make a tab: no more blank tab on a first call or a
  reconnect. Page calls with no tab say how to get one.
- Tabs close on session end, SIGTERM/SIGINT/stdin end, 2 hours idle (blank: 10 minutes), and past 5 per session,
  with a note on the next result. The last page goes to `about:blank`. `owned-<pid>.json` lets the next server
  close a crashed one's tabs. No owned tab for 5 minutes: the server disconnects.
- The start line carries the limits; log lines for connect, disconnect, each close (host only), session end.
  ADR 0005. Tests: `test/tab-owners.test.js` (in process, injected time), `test/tab-lifecycle.test.js` (spawned
  servers, short limits). Not deployed: the lead restarts.

## 2026-12-03 - The network buffer is capped at 1 MB (Jarvis #1130)

- `playwright-core` pinned to 1.58.2. `patches/playwright-core+1.58.2.patch`, applied by `patch-package
  --error-on-fail` from `postinstall`, makes its one `Network.enable` send 1 MB limits. A patch that cannot
  apply fails `npm ci` and names the file.
- `checkNetworkBufferCap()` in `index.js` is the one check. The start line (HTTP, and a new stdio line) says
  `buffer cap 1 MB: present` or `MISSING`; the static test uses the same function. `package-lock.json` fixed to
  agree with `package.json` (2.2.0, `engines`).
- Tests: `test/network-buffer-cap.test.js` (static, never skips) and `test/network-buffer-cap-browser.test.js`
  (a throwaway headless browser: a body over 1 MB cannot be read back; fails without the patch). ADR 0004.
  Not deployed: the lead restarts.

## 2026-12-03 - The Teams block is off unless a settings file switches it on (Jarvis #1147)

- `~/.config/jarvis/chrome-mcp.json` with `"teams_block": "on"` switches the block on; anything else, or no
  file, means off. Read once at start; one start log line names the state and, when off, the reason.
- Off: no Teams refusal and `TeamsGuard` is not started (no second CDP connection). On: as #1125.
- One value, `teamsBlockOn`, checked in `teamsRefused` and `guardOwnedTab`. ADR 0003 (partly supersedes 0002).
- Tests: `test/teams-setting.test.js` (loader and start line, no browser), `test/teams.test.js` (the #1125
  cases run with a settings file that says on; off cases; connection count). Not deployed: the lead restarts.

## 2026-12-03 - Agents never open Teams (Jarvis #1125)

- Teams hosts and `msteams:` refused at navigate, new tab, tab select and link click.
- `TeamsGuard`: a second CDP connection; Fetch blocks Teams requests in the session's own tabs and their
  popups, so redirects, scripts and clicks cannot load Teams. Other tabs are never blocked. ADR 0002.
- Tests: `test/teams.test.js` (stdio and HTTP, a throwaway headless browser and a local stand-in host).
  Node 22 or later. Not deployed: the lead restarts the launchd server.

## 2026-11-24 - One server for every session, over HTTP (Jarvis #922)

- `node index.js --http <port>`: streamable HTTP on 127.0.0.1; one shared Chrome connection; each MCP
  session has its own `Server`, tab and mode (AsyncLocalStorage). Tabs open one at a time, matched by
  target id. Web pages refused by Host and Origin. A session's tab closes with it.
- ADR 0001. Tests: `test/http.test.js` (isolation and the tab race against the real Chrome on 9222).
- Witnessed PASS on Jarvis #922; the launchd daemon is in Jarvis `services/mcp-daemons/`, not installed yet.
