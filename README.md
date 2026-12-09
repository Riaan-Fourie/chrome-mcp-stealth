# Chrome MCP Stealth

MCP server for stealth browser automation via Chrome DevTools Protocol. Connects to a real Chrome instance with human-like interaction patterns (Bezier mouse curves, Gaussian typing delays, scroll jitter) to avoid bot detection.

## Why

Standard browser automation tools (Playwright, Puppeteer, Selenium) are trivially detected by modern anti-bot systems. Sites fingerprint mouse movements (straight lines, instant teleportation), typing patterns (uniform delays), and JavaScript properties (`navigator.webdriver`, missing plugins) to block automated access.

Chrome MCP Stealth solves this by layering human-like behavior on top of Playwright's CDP connection to a real Chrome instance — not a headless browser, not a fresh profile, but your actual browser with cookies, extensions, and history intact.

## Features

- **Stealth mode**: Bezier mouse movement, Gaussian keystroke delays, scroll jitter, anti-detection JS patches
- **Fast mode**: Instant actions with no delays — available on non-protected domains
- **Security**: 4-layer defense against prompt injection, data exfiltration, and credential leaks
- **Single file**: Entire server is one `index.js` file (~630 lines)

## How Stealth Works

**Mouse movement** follows cubic Bezier curves with randomized control points, producing natural arcs instead of straight lines. Each move uses 12–50 interpolation steps with ease-in-out timing and occasional overshoot corrections.

**Typing** uses Gaussian-distributed inter-key delays (~75ms mean), with extra pauses after punctuation and periodic "thinking pauses" every ~10 characters — mimicking human typing rhythm.

**Scrolling** is broken into jittered multi-step increments with settling delays, avoiding the instant jumps that flag automation.

**Anti-detection patches** remove `navigator.webdriver`, clean Playwright/Selenium artifacts from `window`, inject realistic `chrome.runtime` and plugin stubs.

See [ARCHITECTURE.md](ARCHITECTURE.md) for full implementation details.

## Security Model

1. **Prompt injection scanner** — 20+ regex patterns detect instruction override attempts, social engineering, and data exfiltration commands in page content
2. **Content sanitization** - Hidden text is left out of the snapshot: elements with `display: none`, `visibility: hidden`, `aria-hidden`, `opacity: 0`, `font-size: 0` or a box of zero width and height, and anything inside `<script>`, `<style>` or `<template>`. The value of a password field is never shown. Text moved off screen is not stripped
3. **Content spotlighting** - All page content is wrapped in `<EXTERNAL_CONTENT trust="untrusted">` tags with security footers. A closing tag inside the page text is escaped, so a page cannot end the block early
4. **Domain controls** — Cloud metadata endpoints are blocked entirely; banking/email domains trigger warnings; stealth-only domains enforce stealth mode
5. **Microsoft Teams block (off by default)** - when switched on, agents cannot open Teams: Teams links are refused, and in the agent's own tabs every request to a Teams host is blocked before it leaves Chrome ([ADR 0002](docs/adr/0002-never-open-teams.md), [ADR 0003](docs/adr/0003-teams-block-is-a-setting.md))

Additionally, all output is scanned for credential patterns (API keys, tokens, JWTs) and redacted before being returned.

## Tools (11)

| Tool | Purpose |
|------|---------|
| `chrome_set_mode` | Switch between stealth/fast mode |
| `chrome_navigate` | Navigate to URL; optional `waitFor` (selector to wait for) and `settleMs` (fixed pause) |
| `chrome_snapshot` | Get a sanitized text snapshot of the page (headings, paragraphs, lists, code, links, buttons, field values); optional `selector` snapshots one element; cut at 8,000 characters |
| `chrome_screenshot` | Take PNG screenshot at screen (CSS pixel) size; `detail: "high"` for device pixels; `fullPage` for the whole page |
| `chrome_click` | Click element (Bezier mouse in stealth); optional `waitFor` and `settleMs`, as for `chrome_navigate` |
| `chrome_type` | Type text (Gaussian delays in stealth) |
| `chrome_tabs` | List/switch/create/close tabs |
| `chrome_evaluate` | Run JS in page context (output redacted) |
| `chrome_wait` | Wait for selector or timeout |
| `chrome_scroll` | Scroll up/down (jittered in stealth) |
| `chrome_page_info` | Get current URL, title, domain risk |

## Setup

1. Launch Chrome with CDP:
   ```bash
   /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
     --remote-debugging-port=9222 \
     --user-data-dir=~/.chrome-debug-profile
   ```

2. Install and run:
   ```bash
   npm install
   npm start
   ```

   `npm install` and `npm ci` also apply a small patch to `playwright-core` (see "Network buffer cap" below).

3. Register in your MCP config:
   ```json
   {
     "chrome-stealth": {
       "command": "node",
       "args": ["path/to/chrome-mcp/index.js"],
       "env": { "CDP_ENDPOINT": "http://127.0.0.1:9222" }
     }
   }
   ```

## One server for every session (HTTP)

`node index.js --http 3140` serves the same tools at `http://127.0.0.1:3140/mcp` to every Claude session at
once, instead of one stdio process per session. The Chrome connection is shared; each session keeps its own
tab and its own mode. Loopback only; requests from web pages are refused. See
[ADR 0001](docs/adr/0001-one-server-for-every-session-over-http.md).

```json
{ "chrome-stealth": { "type": "http", "url": "http://127.0.0.1:3140/mcp" } }
```

## Agent tabs: an owner and a short life

Every tab a session opens is that session's own, and so is every popup from one of its tabs. A session gets a
tab only from `chrome_navigate` (when it has none) or `chrome_tabs new`; connecting, listing tools,
`chrome_tabs list`, `select` and `close`, and `chrome_set_mode` open no tab. A tab the session only selected is
never its own, and nothing below closes it.

- A session's tabs close when it ends: an HTTP DELETE, 24 hours with no request, or stdin closing in stdio mode.
- A tab on a page closes after 2 hours with no call, a tab still on `about:blank` after 10 minutes. The
  session's next result starts with a note naming the page's address and title; `chrome_navigate` there opens it
  again. If it was the current tab, the next call that acts on the page returns only the note.
- A session keeps at most 5 tabs. Opening a sixth closes the one used least recently that is not current, and
  that call's result names it.
- The last page in Chrome is never closed: it goes to `about:blank` instead.
- On SIGTERM, SIGINT or stdin end the server closes its tabs (within 5 seconds) and exits. Each process lists
  its tabs in `owned-<pid>.json` in the state folder, so after a crash the next server closes them.
- With no owned tab for 5 minutes the server lets go of Chrome; the next call reconnects.

| Variable | Default | What it sets |
|------|------|------|
| `CHROME_MCP_TAB_IDLE_MS` | `7200000` (2 hours) | a page with no call closes after this |
| `CHROME_MCP_BLANK_IDLE_MS` | `600000` (10 minutes) | a blank tab with no call closes after this |
| `CHROME_MCP_DISCONNECT_AFTER_MS` | `300000` (5 minutes) | with no owned tab this long, disconnect |
| `CHROME_MCP_STATE_DIR` | `~/.local/state/chrome-mcp` | where `owned-<pid>.json` lives |

The start line shows them all, for example `chrome-mcp: serving ... buffer cap 1 MB: present, tab idle 2 hours,
blank idle 10 minutes, cap 5 tabs per session, disconnect after 5 minutes, state dir ...)`. The log has one line
for each connect, disconnect, closed tab (reason and host only) and session end. See
[ADR 0005](docs/adr/0005-every-agent-tab-has-an-owner-and-a-short-life.md).

## Waiting inside a navigate or a click

`chrome_navigate` and `chrome_click` take two optional arguments. With neither, a call behaves as it always did.

- `waitFor`: a selector. After the navigation or the click, the call waits until the element is visible (the
  same wait `chrome_wait` makes), then returns its usual lines plus `Found: <selector>`. If a click starts a
  page load, the wait runs on the new page.
- `settleMs`: a fixed pause in milliseconds, from 0 to 10000. A larger number is cut to 10000, and the result
  says so.

The order in one call is: the action (in stealth mode with its usual delays), then the wait for `waitFor`, then
the `settleMs` pause, then the call reads the address and the title and builds its result. With both set, the
pause starts once the element is visible.

The wait gives up after 5000 ms. There is no timeout argument: for a longer wait, call `chrome_wait` with
`timeout`. If the element is not visible by then, or `waitFor` is not a usable selector, the call returns an
error result. Its text is `Error:` and the call's usual first line (`Navigated to <url>` or
`Clicked: <selector>`), then a line that names `waitFor` and the selector and, for a timeout, says
`timed out after 5000ms`. The navigation or click has already happened, so do not repeat it. No `settleMs` pause
is paid after a failure. The server never re-runs such a call, whatever the text says
([ADR 0007](docs/adr/0007-a-failed-wait-after-an-action-is-never-re-run.md)). A wrong kind of value (an empty or non-string `waitFor`, a `settleMs` that
is negative or not a number) is refused before the action runs, and the error names the argument. A blocked
domain, a Teams refusal and a click with no tab return as before, without waiting.

## Reading a page with chrome_snapshot

`chrome_snapshot` returns the page's text as Playwright's accessibility tree (`ariaSnapshot()`): each heading with
its level, each paragraph, code, list items, links with their addresses, buttons and the value of a text field.
The result starts with the `Page:` and `URL:` lines, then the content between the `EXTERNAL_CONTENT` labels, then
the `SECURITY:` footer, then any injection warning.

- `selector` (optional): a CSS or Playwright selector, as `chrome_click` takes it. It snapshots only that
  element, and it must match exactly one element. Leave it out for the whole page.
- The content is cut at 8,000 characters. When it is cut, a note after the footer says how many characters were
  kept, how long the full text is, and that `selector` narrows the snapshot. The cut never splits an emoji.
  Credentials are redacted, and the page is scanned for injection phrases, before the cut.
- Hidden text and password values are taken out first (see Security Model, item 2). The page is touched only when
  it has something to hide: `aria-hidden` is set on those elements for the length of the call and put back after
  it ([ADR 0008](docs/adr/0008-snapshot-from-aria-snapshot.md)).
- A failure is an error result, never a different kind of content. A selector that matches nothing gives an error
  after 5000 ms of reading (the same limit as `waitFor`). A selector that matches several elements, or is not valid,
  gives an error at once. Each error names the selector.
- The 5000 ms limit covers the read only. Taking the temporary marks off has its own second 5000 ms bound, and
  the redaction and the injection scan after them have no limit. Two snapshots of one tab take turns, so a snapshot
  that waits behind another takes longer than 5000 ms in total.

## Microsoft Teams block

The block is off unless a settings file switches it on. To switch it on, create
`~/.config/jarvis/chrome-mcp.json` with this content and restart the server:

```json
{"teams_block": "on"}
```

Only the exact value `"on"` counts. A missing file, a missing key, any other value or a file that cannot be
read or parsed leaves the block off. The server reads the file once, at start, and logs one line:
`chrome-mcp: Teams block on (settings file)`, or `chrome-mcp: Teams block off (<reason>)` where the reason is
`no settings file`, `no teams_block key`, `other value` or `unreadable`. It is not a tool argument, a request
header or an environment variable. See [ADR 0003](docs/adr/0003-teams-block-is-a-setting.md).

## Network buffer cap

Playwright's one Chromium `Network.enable` call sends no limits, so Chromium keeps up to 200 MB of response
bodies for each tab, for each DevTools client. chrome-mcp never reads a response body, so a patch makes that
call send `maxTotalBufferSize` and `maxResourceBufferSize` of 1 MB (1048576 bytes). The patch is
`patches/playwright-core+1.58.2.patch`, applied by `patch-package` from `postinstall`. If it cannot apply,
`npm ci` fails and names it.

`playwright-core` is pinned to exactly 1.58.2. Upgrading it means making a new patch for the new version:
`test/network-buffer-cap.test.js` fails until the cap is present again. The start line says whether it is:
`chrome-mcp: serving ... buffer cap 1 MB: present`, or `MISSING`. See
[ADR 0004](docs/adr/0004-cap-the-network-buffer.md).

## Stealth-Only Domains

LinkedIn (`linkedin.com`, `www.linkedin.com`) enforces stealth mode — fast mode is blocked. This is enforced at 5 layers: navigation, mode switch, every interaction, post-redirect, and tab switch.

## Dependencies

- `@modelcontextprotocol/sdk` — MCP protocol implementation
- `playwright-core` — Chrome DevTools Protocol connection (pinned to 1.58.2, patched at install)
- `patch-package` — applies the committed patch to `playwright-core` at install

## License

MIT
