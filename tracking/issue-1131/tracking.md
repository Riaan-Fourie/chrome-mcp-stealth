# Issue #1131: Every agent tab has an owner and a short life

L5 under the Jarvis L4 #1129, the third and last. Branch `feat/1131-tab-owners-short-life`, cut from `origin/feat/1130-cap-network-buffer` at `6f00dd8` (the reviewed head of #1130). Draft PR into `feat/1130-cap-network-buffer` (stacked, retargeted to `main` after #1130 merges); the builder never merges. Bound by decisions 1 to 17 and 20 to 26 of the "## L4 plan" comment on #1129. Serves witness checks W1, W2, W3, W4, W7 and W8.

## 1. Scope pins
1. One registry in `index.js`: CDP target id to owning session, with last-call time, last URL and title. Ownership is read from it and nowhere else; `TeamsGuard.owners` and the per-session `ownsPage` flag go (decision 1, tech lead ruling 3).
2. A tab joins the registry in the same step as the `Target.createTarget` reply, with no `await` in between (decision 2). A popup joins its opener's owner before its first request, whether the Teams block is on or off (decision 3).
3. Only `chrome_navigate` (with no current tab) and `chrome_tabs new` make a tab (decisions 4 and 5). A call that acts on the page with no current tab returns: "This session has no tab. Call chrome_navigate with a URL, or chrome_tabs new."
4. Limits, from the environment, with these defaults: `CHROME_MCP_TAB_IDLE_MS` 7200000, `CHROME_MCP_BLANK_IDLE_MS` 600000, `CHROME_MCP_DISCONNECT_AFTER_MS` 300000, `CHROME_MCP_STATE_DIR` `~/.local/state/chrome-mcp`. At most 5 owned tabs per session. Rules checked every minute (decisions 8 to 14, 21).
5. Note text (decision 11): "Tab closed after <the limit in effect> without a call. It was on <URL> (<title>). To go back, call chrome_navigate with that URL." The cap uses the same shape with its own reason, and its note arrives in the result of the call that caused the close (tech lead ruling 4).
6. Every close by the server goes through the one-at-a-time tab queue; the last page in Chrome is navigated to `about:blank` and released instead (decision 15).
7. `owned-<pid>.json` in the state folder, written on every change; SIGTERM, SIGINT and stdin end close every owned tab within 5 seconds; dead servers' files for the same CDP endpoint are swept at start and at each minute check (decisions 16 and 17).
8. Disconnecting is `browser.close()` on the Playwright connection plus closing the Teams guard's socket; never `context.close()`, never CDP `Browser.close` (decision 22). After a reconnect, tabs are found again by target id and the guard protects every registry tab (decision 23).
9. Logging (decision 20, tech lead ruling 1): the start line #1130 made is extended with the limits in effect (tab idle, blank idle, cap per session, disconnect-after, state dir); no second start line; the `chrome-mcp: Teams block ...` line is left alone. One stderr line each for connect, disconnect, each tab the server closes (reason and host only) and each session end.
10. `test/teams.test.js`'s "reads only CDP_ENDPOINT" assertion becomes an exact allowlist: `CDP_ENDPOINT`, `CHROME_MCP_TAB_IDLE_MS`, `CHROME_MCP_BLANK_IDLE_MS`, `CHROME_MCP_DISCONNECT_AFTER_MS`, `CHROME_MCP_STATE_DIR`. No env var touches the Teams state (tech lead ruling 5).
11. Criteria 22 and 25 apply when the Teams block is on; their tests switch it on through a settings file they write, never an env var (tech lead ruling 2).
12. Docs: ADR 0005, superseding ADR 0001's "a tab a session opened stays open when the session ends" (tech lead ruling 6); a README section; a PROGRESS.md entry. `package-lock.json` gains the one `"hasInstallScript": true` line npm adds (tech lead ruling 7).
13. The repo is public: no client names, private paths or real URLs in code, tests or docs. Test pages are served from 127.0.0.1.
14. Not in this L5: the buffer cap (#1130), refusing `chrome_tabs select` or `close` on a tab the session does not own, the rewrite onto a client that attaches only to its own tabs.

## 2. Pass 0: prerequisites
1. #1147 merged (`c906feb`) and #1130's reviewed head (`6f00dd8`) under this branch.
2. Node 22 or later. A headless Chromium: `CHROME_BIN` in CI, the Playwright cache on the Mac. Never the Chrome on port 9222.
3. The suite runs as `CDP_ENDPOINT=http://127.0.0.1:9 npm test`, one test file at a time.

## 3. Acceptance criteria

Criteria 1 to 29 are the criteria of the #1131 comment "## Acceptance criteria", verbatim in the bold part. Two test files carry them: `test/tab-owners.test.js` drives the server's own functions in the test process against a throwaway headless browser (time injected), and `test/tab-lifecycle.test.js` spawns real server processes against one.

Pass 1: who owns a tab
1. **Given a session calls `chrome_tabs new` twice, when both calls return, then both tabs are in its set in the registry.**
   - Testability: false if, after two `chrome_tabs new` calls, the registry holds fewer than two target ids for the session, or holds the first tab for no one. Witnessed in `test/tab-owners.test.js` (the registry read after the calls, matched against the browser's page list). Fixtures: a local site on 127.0.0.1. Environment: a throwaway headless browser. Setup: none. Derived from: #1131 body, scope bullet 1; decision 1; #1109 round 2, 4.1 (leak 1).
2. **Given an owned tab opens a popup by a `target=_blank` link or by `window.open`, when the popup appears, then it joins the same owner before its first request. The same holds for a popup of that popup.**
   - Testability: false if, at the moment the local site receives the popup's first request, the registry does not yet hold the popup for the owner; or if a popup of that popup is not in the owner's set. Run with the Teams block off and on. Witnessed in `test/tab-owners.test.js` (the site checks the registry inside its request handler). Fixtures: a page with a `target=_blank` link and a `window.open` button. Environment: as criterion 1. Setup: none. Derived from: decision 3; #1109 round 1, 1.5 and round 2, 4.2 (leak 3).
3. **Given a popup opened by a tab the session does not own, when any rule runs, then the popup is in no set and is never closed.**
   - Testability: false if the popup appears in the registry, or is closed by the idle rules, the cap, a session end or a process stop. Witnessed in `test/tab-owners.test.js` (a tab opened outside the server opens a popup; every rule then runs with time far ahead). Fixtures: as criterion 2. Environment: as criterion 1. Setup: a tab opened over the browser's own `/json/new`. Derived from: decision 3.
4. **Given a session selects a tab it did not open, when the session ends or any limit fires, then that tab stays open and unchanged.**
   - Testability: false if the selected tab is closed, or its address changes, after the limits fire or the session ends. Witnessed in `test/tab-owners.test.js`. Fixtures: as criterion 3. Environment: as criterion 1. Setup: as criterion 3. Derived from: decision 6.

Pass 2: when a tab is made
5. **Given a session that connects and lists tools, when it makes no tool call, then no tab opens.**
   - Testability: false if the browser's page list changes after an HTTP session initialises and lists tools. Witnessed in `test/tab-lifecycle.test.js` (a spawned HTTP server; the page list before and after). Fixtures: none. Environment: as criterion 1. Setup: none. Derived from: #1129 comment "## 3 Dec: scope addition, blank tabs" 2.1; decision 4; witness check W8.
6. **Given a new session, when its first call is `chrome_tabs list`, `chrome_tabs select`, `chrome_tabs close` or `chrome_set_mode`, then no tab opens.**
   - Testability: false if any of these first calls adds a page to the browser's list. Witnessed in `test/tab-lifecycle.test.js`, one new session for each call. Fixtures: none. Environment: as criterion 5. Setup: none. Derived from: decision 4; the blank-tab comment 1.2.
7. **Given a new session, when its first call is `chrome_tabs new` with a URL, then exactly one tab opens.**
   - Testability: false if the page list grows by anything but one, or the new page is not on the URL. Witnessed in `test/tab-lifecycle.test.js`. Fixtures: a local site. Environment: as criterion 5. Setup: none. Derived from: decision 4; the blank-tab comment 1.3.
8. **Given a new session, when its first call is `chrome_navigate`, then exactly one tab opens, and it goes to the URL.**
   - Testability: false if the page list grows by anything but one, or that page is not on the URL. Witnessed in `test/tab-lifecycle.test.js`. Fixtures: as criterion 7. Environment: as criterion 5. Setup: none. Derived from: decision 4.
9. **Given a session with no current tab, when it calls a tool that acts on the page, then no tab opens, and the result says to call `chrome_navigate` or `chrome_tabs new`.**
   - Testability: false if any of snapshot, screenshot, click, type, evaluate, scroll, page_info or `chrome_wait` with a selector opens a page, or returns anything but the no-tab message. Also false if `chrome_wait` with only a time needs a tab. Witnessed in `test/tab-lifecycle.test.js`. Fixtures: none. Environment: as criterion 5. Setup: none. Derived from: decision 5.

Pass 3: session end
10. **Given a session that owns tabs and a popup, when it ends with an HTTP DELETE, then all of them close and no other tab changes.**
    - Testability: false if, within 10 seconds of the DELETE, any of the session's tabs or its popup is still in the page list, or any other page (another session's, an unowned one) is gone or moved. Witnessed in `test/tab-lifecycle.test.js` (a spawned HTTP server, two sessions, one unowned tab). Fixtures: a page with a `target=_blank` link. Environment: as criterion 5. Setup: none. Derived from: decision 7; #1109 round 2, 4.4; witness check W1.
11. **Given a stdio server that owns tabs, when its stdin closes, then it closes them and exits.**
    - Testability: false if the stdio server's tabs are still open after its stdin closes, or the process is still running 10 seconds later. Witnessed in `test/tab-lifecycle.test.js` (a spawned stdio server). Fixtures: as criterion 7. Environment: as criterion 5. Setup: none. Derived from: decisions 7 and 17.

Pass 4: limits
12. **Given an owned tab on `about:blank`, when 10 minutes pass with no call on it, then it closes within a minute, and no note is left.**
    - Testability: false if a blank owned tab is open after the minute check that follows its limit, or if the session's next result carries a note. Witnessed in `test/tab-owners.test.js` (the minute check run with time injected past `CHROME_MCP_BLANK_IDLE_MS`, and before it, where the tab must stay) and in `test/tab-lifecycle.test.js` (a spawned server's own minute timer with a short limit). Fixtures: none. Environment: as criterion 1. Setup: none. Derived from: decision 9; the blank-tab comment 2.2.
13. **Given an owned tab on a page, when 2 hours pass with no call on it, then it closes within a minute, and the session's next result starts with a note that names its last URL and title.**
    - Testability: false if the tab is open after the minute check that follows its limit, or the next result does not start with the note text of decision 11, with the tab's last URL and title. Witnessed in `test/tab-owners.test.js` (time injected) and `test/tab-lifecycle.test.js` (a short limit). Fixtures: a local page with a title. Environment: as criterion 1. Setup: none. Derived from: decisions 10 and 11; #1109 round 2, 4.6.
14. **Given that tab was the session's current tab, when the next call acts on the page, then the call does not run and returns only the note.**
    - Testability: false if the call runs (for example a snapshot of another page) or returns anything besides the note. Witnessed in `test/tab-owners.test.js`. Fixtures: as criterion 13. Environment: as criterion 1. Setup: none. Derived from: decision 12.
15. **Given that note, when the session calls `chrome_navigate` with the URL, then a new owned tab opens on it.**
    - Testability: false if no new tab opens, the new tab is not on the URL, or it is not in the session's set. Witnessed in `test/tab-owners.test.js`. Fixtures: as criterion 13. Environment: as criterion 1. Setup: none. Derived from: decision 12; witness check W3.
16. **Given a session killed with no DELETE, when its tabs pass their limits, then they close the same way.**
    - Testability: false if a session that stops calling without a DELETE keeps its tabs past their limits and the next minute check. Witnessed in `test/tab-lifecycle.test.js` (a spawned HTTP server with short limits, whose client stops without a DELETE; the server's own minute timer closes the tabs). Fixtures: as criterion 7. Environment: as criterion 5. Setup: `CHROME_MCP_TAB_IDLE_MS` and `CHROME_MCP_BLANK_IDLE_MS` set short. Derived from: decision 13; #1109 round 2, 4.5 (leak 2); witness check W3.
17. **Given a session with 5 owned tabs, when a sixth arrives by `chrome_tabs new` or as a popup, then the least recently used tab that is not current closes, and the next result names it.**
    - Testability: false if the session holds more than 5 owned tabs after the sixth arrives, if the tab closed is not the least recently used one that is not current, or if the result of the call that caused the close does not name that tab's address. Witnessed in `test/tab-owners.test.js`, for `chrome_tabs new` and for a popup. Fixtures: as criterion 2. Environment: as criterion 1. Setup: none. Derived from: decision 14; tech lead ruling 4; witness check W2.
18. **Given the server is about to close a tab, when that tab is the last page in Chrome, then the tab goes to `about:blank` and is released, not closed.**
    - Testability: false if the browser is left with no page, or the tab is still in the registry after the release. Witnessed in `test/tab-owners.test.js` (every other page closed first, then the session ends). Fixtures: none. Environment: as criterion 1. Setup: the test closes the other pages over the browser's own endpoint and reopens one after. Derived from: decision 15; the chrome-stealth skill, "Signature 2".

Pass 5: process end
19. **Given a server process that owns tabs, when it gets SIGTERM or SIGINT, then it closes them within 5 seconds, deletes its `owned-<pid>.json` and exits.**
    - Testability: false if, 5 seconds after the signal, any of its tabs is open, its state file exists, or the process runs. Witnessed in `test/tab-lifecycle.test.js`, once for each signal. Fixtures: a temporary state folder. Environment: as criterion 5. Setup: none. Derived from: decisions 16 and 17.
20. **Given the file of a dead process for the same CDP endpoint, when another server starts or runs its minute check, then it closes the listed tabs that still exist and deletes the file.**
    - Testability: false if a listed tab that exists is still open, or the file still exists, after a server starts (spawned) or after a minute check (in the test process). Witnessed in `test/tab-lifecycle.test.js` (start) and `test/tab-owners.test.js` (minute check). Fixtures: a state file written by the test for the pid of a process that has exited, listing tabs the test opened and one target id that does not exist. Environment: as criterion 1. Setup: none. Derived from: decision 17.
21. **Given a file whose pid is alive, or a file for another CDP endpoint, when a server sweeps, then the file and its tabs are not touched.**
    - Testability: false if either file is changed or removed, or any tab it lists is closed. Witnessed in the same tests as criterion 20. Fixtures: a file with the test process's own pid; a file with a dead pid and another endpoint. Environment: as criterion 1. Setup: none. Derived from: decision 17.

Pass 6: the Chrome connection
22. **Given no owned tab and no call running, when 5 minutes pass, then the server closes the Playwright connection and the Teams guard's socket and logs it, and Chrome and every tab are unchanged.**
    - Testability: false if, after the disconnect limit, the server still holds a WebSocket to the browser (Playwright's or the guard's), writes no disconnect line, or any page is gone or moved. Applies with the Teams block on (tech lead ruling 2). Witnessed in `test/tab-lifecycle.test.js` (a spawned server through a counting proxy that reports open browser sockets, with `CHROME_MCP_DISCONNECT_AFTER_MS` short and a settings file that switches the block on). Fixtures: a settings file written by the test. Environment: as criterion 5. Setup: none. Derived from: decisions 21 and 22; witness check W4.
23. **Given a disconnected server, when a call arrives, then it reconnects and the call works.**
    - Testability: false if the first call after a disconnect fails, or opens a socket that is not then used. Witnessed in the same test as criterion 22. Fixtures: as criterion 22. Environment: as criterion 5. Setup: none. Derived from: decision 23; witness check W4.
24. **Given a session with several owned tabs, when the connection to Chrome is rebuilt, then its tabs that still exist stay its own, its current tab is found again by target id, and no new tab opens.**
    - Testability: false if, after the connection drops and the next call reconnects, the registry holds a different set for the session, the current tab is another target, or the page list grows. Witnessed in `test/tab-owners.test.js` (a proxy between the server and the browser drops every socket). Fixtures: a proxy. Environment: as criterion 1. Setup: none. Derived from: decision 23; the blank-tab comment 1.4.
25. **Given the Teams guard starts again after a reconnect, when it is up, then it protects every tab in the registry, not only current ones.**
    - Testability: false if, after a reconnect, a Teams request from an owned tab that is not current reaches the stand-in Teams host. Applies with the Teams block on (tech lead ruling 2). Witnessed in `test/tab-owners.test.js` (the block switched on through a settings file the test writes; after the proxy drops every socket and a call reconnects, a non-current owned tab is driven to the stand-in Teams host over the test's own connection). Fixtures: a settings file, the stand-in host `teams.test`. Environment: as criterion 1. Setup: none. Derived from: decision 23; L4 plan section 5, review focus 5.

Pass 7: logging, safety and tests
26. **Given the server, when it starts, connects, disconnects, closes a tab or ends a session, then it writes one stderr line, with the host only and never a full URL. The start line shows every limit in effect.**
    - Testability: false if any of these events writes no line or more than one, if any stderr line holds a path or query of a test URL, or if the start line lacks the tab idle, blank idle, cap, disconnect-after or state dir values in effect. Witnessed in `test/tab-lifecycle.test.js` (a spawned server's stderr) and in the start line tests of `test/network-buffer-cap.test.js`. Fixtures: URLs with a distinctive path and query. Environment: as criterion 5. Setup: none. Derived from: decision 20; tech lead ruling 1.
27. **Given a tab the server did not open and that no owned tab opened, when any rule fires, then that tab is never closed, navigated, reloaded or blocked.**
    - Testability: false if such a tab changes target id or address, or its page is requested again (a reload), across the rules in either test file. Witnessed in `test/tab-owners.test.js` and `test/tab-lifecycle.test.js` (an unowned tab on a local page whose requests the site counts; checked at the end). Fixtures: a local site that counts requests per path. Environment: as criterion 1. Setup: as criterion 3. Derived from: L4 plan section 5, review focus 1.
28. **Given the new tests, when they run, then they use a throwaway headless browser and a temporary state folder, never the Chrome on 9222, and the time rules run with short limits or injected time.**
    - Testability: false if a new test reads `CDP_ENDPOINT` from the environment for its browser, uses port 9222, or starts a server without a temporary `CHROME_MCP_STATE_DIR`; or if any existing test that starts the real entry point does so without one. Witnessed in the test sources (read in the review) and in a source check in `test/tab-lifecycle.test.js`. Fixtures: none. Environment: none. Setup: none. Derived from: decision 24.
29. **Given the existing tests and #1125's, when they run with the new ones, then all pass.**
    - Testability: false if any test in the suite fails. Witnessed in `CDP_ENDPOINT=http://127.0.0.1:9 npm test` on the Mac and in CI on the PR. Fixtures: as above. Environment: a throwaway headless browser. Setup: none. Derived from: decision 24.

Also required (checked by reading the diff): ADR 0005, which supersedes ADR 0001's "a tab a session opened stays open when the session ends"; a README section; a PROGRESS.md entry; nothing in the repo that names a client or a private path.

## 4. Witness checks
W1, W2, W3, W4, W7 and W8 of the L4 plan, run by the separate witness on the live server running the reviewed head and on a copy at port 3149 (W3, W4). Not run by the builder. The builder's own witness, on a throwaway browser and port, is under `artifacts/`.

## 5. Source list
- Jarvis #1131, body and the comment "## Acceptance criteria" (criteria 1 to 29 verbatim, with Given/When/Then kept and Testability added).
- Jarvis #1129, comment "## L4 plan (3 Dec 2026)": decisions 1 to 17 and 20 to 26, witness list W1 to W8, section 4 (deploy), section 5 (review focus).
- Jarvis #1129, comment "## 3 Dec: scope addition, blank tabs" (the blank-tab bug, with line numbers on `71c7a62`).
- Jarvis #1129, comment "## Tech lead: build order and rulings (3 Dec)", rulings 2.1, 2.4 and 2.6.
- Tech lead rulings for #1131 in the dispatch: the start line, criteria 22 and 25 with the block on, one record of ownership, the cap note's place, the env allowlist, ADR 0005, the lock line.
- Spike #1109, "## Round 2: the long-term fix", sections 1.5, 1.7 and 4.
- ADR 0001 (the line this L5 supersedes), ADR 0002 and 0003 (the Teams guard and its setting), ADR 0004 and #1130's start line tests.
