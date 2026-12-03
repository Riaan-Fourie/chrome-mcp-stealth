# Progress - chrome-mcp

Session log. One short entry per work session.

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
