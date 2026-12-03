# 0003 - The Teams block is a setting, off unless a settings file says on

**Status:** accepted (Jarvis #1147). Partly supersedes [ADR 0002](0002-never-open-teams.md), which said no
switch turns the block off. Since [ADR 0005](0005-every-agent-tab-has-an-owner-and-a-short-life.md), index.js
reads four more variables (the tab limits and the state folder), so the test below allows exactly those five;
none of them touches the Teams state.

## Context

ADR 0002 made the Teams block always on. The person who uses the agent Chrome decided to keep it off for
now, with nothing removed: their own Teams in Chrome is their fallback when the Teams app fails. The block was
already in `main`, so the next restart of the server would have switched it on.

## Decision

- **One setting:** the block is on only when `~/.config/jarvis/chrome-mcp.json` (under the user's home
  directory) holds `"teams_block": "on"`. A missing file, a missing key, any other value, or a file that
  cannot be read or parsed means off. Only the exact string `"on"` counts.
- **Read once, at start:** the server reads the file when it starts and holds the answer. Editing the file
  takes effect at the next restart.
- **One log line:** at start the server writes one stderr line that starts `chrome-mcp: Teams block`. It
  says `on (settings file)`, or `off` with one reason: `no settings file`, `no teams_block key`,
  `other value` or `unreadable`.
- **When off:** no tool call is refused for Teams, and `TeamsGuard` is not started, so the server opens no
  second CDP connection for it. **When on:** identical to ADR 0002.
- **One place:** a single value, `teamsBlockOn`, set by `configureTeamsBlock()`. The tool-level refusals
  (`teamsRefused`) and the start of the guard (`guardOwnedTab`) both read it, and nothing else does.
- **Not remotely switchable:** the state is never a tool argument, a request header or an environment
  variable. No tool call can change it, and a test keeps `process.env.CDP_ENDPOINT` the only variable
  index.js reads. Tests switch the block on through a settings file they write under a temporary folder.
- **Not created here:** nothing creates the settings file. Missing means off.

## Consequences

- The default is off. Anyone who wants the block must create the file and restart the server.
- A malformed file silently leaves the block off, but the start line says `unreadable`, so it is visible.
- A server that is already running keeps its state until it restarts.
- Later work that changes who owns a tab can read the same `teamsBlockOn` value to decide whether the
  guard runs.
