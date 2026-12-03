# Issue #1147: The Teams block is off unless a settings file switches it on

L5 under the Jarvis L4 #1129. Branch `feat/1147-teams-block-setting`, cut from `origin/main` at `4fd6917`. Draft PR into `main` (this repo has no develop branch); the builder never merges.

## 1. Scope pins
1. The Teams block (#1125, ADR 0002) is active only when the settings file `~/.config/jarvis/chrome-mcp.json`, resolved from the user's home directory, holds `"teams_block": "on"`. A missing file, a missing key, any other value, or a file that cannot be read or parsed means off.
2. The server reads the file once, at start. It writes exactly one stderr line for the state, on its own line, prefixed `chrome-mcp: Teams block`. When off, the line gives one reason: `no settings file`, `no teams_block key`, `other value` or `unreadable`.
3. The state is never a tool argument, a request header or an environment variable. The test that index.js reads only `process.env.CDP_ENDPOINT` keeps passing.
4. When off: no tool call is refused for Teams, and the request-level guard (`TeamsGuard`) is not started, so no extra CDP connection is opened. When on: identical to #1125.
5. The on/off value lives in one place and is checked where the guard starts and where the tool-level refusals are applied, so #1131 can build on it.
6. Tests switch the block on through a settings file they write under a temporary folder: a path passed in code to the loader, or a temporary HOME for a spawned server. Never a new environment variable. The file `~/.config/jarvis/chrome-mcp.json` is never created on the Mac.
7. Docs: ADR 0003 partly supersedes ADR 0002's "no switch turns it off" (0002 is marked, 0003 links it); README says how to switch the block on; PROGRESS.md entry.
8. Not in this L5: tab ownership (#1131), the network buffer cap (#1130), creating the settings file, any camera or microphone block.

## 2. Acceptance criteria

Pass 1: the block is a setting
1. **Given** no settings file, **when** a session asks for an address on a Teams host (`chrome_navigate`, `chrome_tabs new` with a URL, `chrome_tabs select` of a tab on Teams, `chrome_click` on a link to Teams), **then** the call is not refused, **and** no request to a Teams host is blocked in Chrome.
   - Testability: false if any of the four calls returns a `BLOCKED: ... is Microsoft Teams` result, or if the Teams stand-in host is not reached after the navigation. Witnessed in the tool results and the stand-in host's request log. Fixtures: the local stand-in host `teams.test` (`extraTeamsHosts`), a throwaway headless browser. Environment: a server started with no settings file. Setup: none. Derived from: #1129 amendment, section 2, first criterion.
2. **Given** a settings file with no `teams_block` key, any value other than `"on"`, or content that is not valid JSON, **when** the server starts, **then** the block is off, as in criterion 1.
   - Testability: false if any of those files leaves the block on. Witnessed in the loader's result and the start log line. Fixtures: files written under a temporary folder (empty object, `"off"`, `true`, `"ON"`, invalid JSON, a directory in place of the file). Environment: none needed. Setup: none. Derived from: #1147 body, scope, first bullet.
3. **Given** the file says `"teams_block": "on"`, **when** the server starts, **then** every case from #1125 is refused or blocked as before.
   - Testability: false if any #1125 case in `test/teams.test.js` fails with the block on. Witnessed in that test file's results (stdio and HTTP). Fixtures: a settings file with `{"teams_block": "on"}` under a temporary folder, the stand-in host. Environment: throwaway headless browser. Setup: none. Derived from: #1129 amendment, section 2, second criterion.
4. **Given** either state, **when** the server starts, **then** its log names the state in exactly one line, and says why when it is off (no file, no key, other value, or unreadable).
   - Testability: false if the server's stderr holds zero or two lines starting `chrome-mcp: Teams block`, if the line is not its own line, or if the off reason is missing or wrong. Witnessed in the stderr of a spawned server, stdio and HTTP. Fixtures: a temporary HOME with each kind of file. Environment: none needed (no browser connection is made at start). Setup: none. Derived from: #1129 amendment, section 2, third criterion, and the tech lead's ruling 2.
5. **Given** a running server, **when** any tool call is made with any argument or header, **then** the state does not change. No environment variable sets it.
   - Testability: false if a tool argument or an HTTP header (such as `teams_block`, `x-teams-block`) switches an off block on or an on block off, if the tool schema names Teams, or if index.js reads any environment variable other than `CDP_ENDPOINT`. Witnessed in tool results from a running server in both states, and in the source test. Fixtures: the stand-in host. Environment: throwaway headless browser. Setup: none. Derived from: #1129 amendment, section 2, fourth criterion.
6. **Given** the tests from #1125, **when** they run, **then** they switch the block on inside the tests and all pass, with the new tests.
   - Testability: false if any test in the suite fails, or if any test relies on the block being on without writing a settings file. Witnessed in `CDP_ENDPOINT=http://127.0.0.1:9 npm test`. Fixtures: as above. Environment: a throwaway headless browser. Setup: none. Derived from: #1147 body, scope, last bullet.

Also required (checked by reading the diff): ADR 0003, ADR 0002 marked as partly superseded, a README note, a PROGRESS.md entry, and nothing in the repo that names a client or a private path.

## 3. Witness check (internal tier)
On a server running this code with no settings file: a request for `https://teams.microsoft.com/robots.txt` through `chrome_navigate` is not refused and the page loads. Only that address, never the Teams app. The start log line says the block is off. (Run by the separate witness, not by the builder.)

## 4. Source list
- Jarvis #1147, body and the comment "## Acceptance criteria" (criteria 1 to 6 verbatim, with Given/When/Then and Testability added).
- Jarvis #1129, comment "## Amendment: the Teams block goes behind a setting that is off, and this comes first (3 Dec)", sections 1 to 4.
- Jarvis #1125, comment "## 3 Dec: Riaan keeps the block off for now".
- Tech lead rulings for #1147 (settings path, one start line and its reasons, no environment variable, off means no guard).
- ADR 0002 and PR Riaan-Fourie/chrome-mcp-stealth#11 (how the block works today).
