# 0002 - Agents never open Microsoft Teams

**Status:** accepted (Jarvis #1125). Partly superseded by [ADR 0003](0003-teams-block-is-a-setting.md): the
block is now behind a settings file and is off unless the file says on. "No switch turns it off" below no
longer holds; everything else here is how the block works when it is on.

## Context

On 2 Dec 2026 an agent opened a Teams message link in a new tab of the shared agent Chrome while the person
using that Chrome was in a Teams call in another tab. The new tab joined the call with the camera on for
about eight seconds. Closing a tab after it has loaded is too late. Teams is read through the Microsoft 365
connector tools instead.

## Decision

- **Hosts, fixed in code:** `teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com`, their
  subdomains, and `msteams:` links. No flag, environment variable or tool argument turns the block off
  (ADR 0003 adds one switch: the settings file).
  Tests add a stand-in host through `newSession({ extraTeamsHosts })`; that option can only add hosts.
- **Refused at the tool:** `chrome_navigate`, `chrome_tabs new` with a URL, `chrome_tabs select` of a tab
  already on Teams, and `chrome_click` on a link to Teams. Nothing loads and no tab opens. The refusal
  says why and names the Microsoft 365 connector.
- **Blocked at the request, in the session's own tabs:** `TeamsGuard` holds a second CDP connection to the
  browser. It attaches to every tab a session opens and enables `Fetch` with patterns for the Teams hosts
  only. A paused request is failed (`BlockedByClient`) when its URL is Teams and let go otherwise. Frames in
  their own process and workers of that tab are guarded before they start.
- **Popups:** the guard auto-attaches at browser level with `waitForDebuggerOnStart`, filtered to pages. A
  new page whose opener is a guarded tab is guarded before its first request; a popup whose first page was
  blocked is closed. Every other new page is let go at once and the guard detaches from it.
- **Never another tab:** a tab the session did not open (the person's own, or one selected with
  `chrome_tabs select`) never has a request blocked.
- **The agent is told:** every blocked URL is reported on that tool call's result, or the next one. A
  navigation that failed only because of the block reads as the refusal, not as an error.
- **Fail closed:** if the guard cannot start or cannot guard a new tab, the tool call fails and the tab is
  not used.

## Consequences

- A second CDP connection per server process. It needs Node 22 or later (global `WebSocket`).
- Every new page in Chrome waits for the guard as well as for Playwright before it starts, for one round
  trip. Playwright already holds every new page this way, so a hung server could stall new tabs before too.
- A blocked navigation leaves Chrome's error page in the session's tab. Chrome lists that tab under the
  Teams address, but no request reached Teams.
- Not covered: an `msteams:` link opened by a page script or a redirect (no network request, so Fetch never
  sees it), and Teams inside a tab the session selected rather than opened, which the plan leaves untouched
  on purpose.
