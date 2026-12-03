# 0005 - Every agent tab has an owner and a short life

**Status:** accepted (Jarvis #1131). Supersedes [ADR 0001](0001-one-server-for-every-session-over-http.md)'s
consequence "a tab a session opened stays open when the session ends".

## Context

The shared server (ADR 0001) gave each session one tab and closed it when the session ended. Three leaks kept
tabs open anyway. A second `chrome_tabs new` dropped the first tab from the session's hands, and nothing closed
it. A popup from a session's tab belonged to no one. And Claude Code does not end an HTTP session when it exits,
so even a tracked tab waited 24 hours. On top of that, any first call, even `chrome_tabs list`, opened a blank
tab, and a first `chrome_tabs new` opened two. The server also stayed connected to Chrome for good, attached to
every tab.

## Decision

- **One registry of owned tabs**, CDP target id to owning session, with last-call time, last address and title.
  It is the only record of who owns a tab: the Teams guard (ADR 0002) reads it, and the per-session `ownsPage`
  flag and the guard's own `owners` map are gone.
- **A tab joins it in the same step as the `Target.createTarget` reply**, with no `await` in between. A popup
  joins its opener's owner before its first request: through the Teams guard's auto-attach when the block is
  on, and otherwise through Chrome's own target events (`Target.setDiscoverTargets` on a browser-level session
  over Playwright's connection), which arrive while Playwright still holds the new page. A popup of a tab
  nobody owns belongs to nobody.
- **Only `chrome_navigate` (with no current tab) and `chrome_tabs new` make a tab.** Connecting, the tool list,
  `chrome_tabs list`, `select` and `close`, and `chrome_set_mode` open none. A call that acts on the page with
  no current tab returns "This session has no tab. Call chrome_navigate with a URL, or chrome_tabs new."
  Selecting a tab never moves ownership: a selected tab is only borrowed, and no rule closes it.
- **Tabs close** when the session ends (an HTTP DELETE, the 24-hour sweep, stdin closing in stdio mode) and
  when the process stops (SIGTERM, SIGINT: within 5 seconds). A tab on a page closes after 2 hours with no call
  (`CHROME_MCP_TAB_IDLE_MS`), a tab still on `about:blank` after 10 minutes (`CHROME_MCP_BLANK_IDLE_MS`),
  checked every minute. A session holds at most 5 tabs; a sixth closes the one used least recently that is not
  current.
- **The note.** A tab closed by the idle limit or the cap leaves one note on its session, at the start of the
  next result: "Tab closed after 2 hours without a call. It was on <URL> (<title>). To go back, call
  chrome_navigate with that URL." If it was the current tab, the next call that acts on the page returns only
  the note. A cap note arrives in the result of the call that caused it. Notes live in memory only.
- **Every close goes through the one-at-a-time tab queue.** The last page in Chrome is never closed: it goes to
  `about:blank` and is released, because Chrome with no page breaks every CDP connect.
- **After a crash.** Each process lists its owned target ids, its pid and its CDP endpoint in
  `owned-<pid>.json` in `CHROME_MCP_STATE_DIR` (default `~/.local/state/chrome-mcp`), on every change. At start
  and at each minute check, a server closes the tabs listed by any dead pid for the same endpoint and deletes
  that file. A live pid's file, another endpoint's file and a file that cannot be read are never touched.
- **Letting go of Chrome.** With no owned tab for 5 minutes (`CHROME_MCP_DISCONNECT_AFTER_MS`) and no call
  running, the server closes Playwright's socket (`browser.close()`, which on a CDP connection closes only the
  socket in playwright-core 1.58.2) and the Teams guard's socket. Never `context.close()`, never CDP
  `Browser.close`. The next call reconnects; a session's tabs stay its own and its current tab is found again by
  target id. A new Teams guard protects every registry tab, not only current ones.
- **Logging.** The start line carries every limit in effect and the state folder. One stderr line each for
  connect, disconnect, each tab the server closes (the reason and the host, never the full address) and each
  session end.
- **The environment.** index.js reads exactly `CDP_ENDPOINT` and the four variables above, by name. None of them
  touches the Teams state (ADR 0003); the test that guarded "only `CDP_ENDPOINT`" is now that exact list.

## Consequences

- A session that goes silent loses its tabs after 2 hours. It learns the address on its next call. A Claude Code
  process that restarts and resumes starts a new MCP session, so it gets no note; its transcript still holds the
  address. A server restart loses every note.
- A restart of the shared server closes every tab it owns. The code before this ADR did not, so the tabs it
  opened stay until Chrome restarts.
- Stdio copies keep their own Playwright client on every tab while they run, as before.
- A tab opened from an owned tab (a link with `target=_blank`, `window.open`, or "open in new tab" from it) is
  owned too, and closes by the same rules.
- If a dead server's pid is reused by an unrelated process, its file looks alive and is left; its tabs stay
  until Chrome restarts.
- Ownership does not stop another session from selecting or closing a tab (out of scope here). Memory Saver still
  cannot put an owned tab to sleep while the server is connected.
