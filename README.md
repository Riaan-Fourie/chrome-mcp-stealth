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
2. **Content sanitization** — Hidden/invisible elements are stripped before returning page text, preventing injection via zero-size or off-screen elements
3. **Content spotlighting** — All page content is wrapped in `<EXTERNAL_CONTENT trust="untrusted">` tags with security footers
4. **Domain controls** — Cloud metadata endpoints are blocked entirely; banking/email domains trigger warnings; stealth-only domains enforce stealth mode
5. **Microsoft Teams block (off by default)** - when switched on, agents cannot open Teams: Teams links are refused, and in the agent's own tabs every request to a Teams host is blocked before it leaves Chrome ([ADR 0002](docs/adr/0002-never-open-teams.md), [ADR 0003](docs/adr/0003-teams-block-is-a-setting.md))

Additionally, all output is scanned for credential patterns (API keys, tokens, JWTs) and redacted before being returned.

## Tools (11)

| Tool | Purpose |
|------|---------|
| `chrome_set_mode` | Switch between stealth/fast mode |
| `chrome_navigate` | Navigate to URL |
| `chrome_snapshot` | Get sanitized accessibility tree |
| `chrome_screenshot` | Take PNG screenshot |
| `chrome_click` | Click element (Bezier mouse in stealth) |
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
