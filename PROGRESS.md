# Progress - chrome-mcp

Session log. One short entry per work session.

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
