# Issue #1130: Cap Playwright's network buffer at 1 MB, with a guard against upgrades

L5 under the Jarvis L4 #1129. Branch `feat/1130-cap-network-buffer`, cut from `origin/main` at `c906feb` (after #1147). Draft PR into `main` (this repo has no develop branch); the builder never merges. Bound by decisions 18 to 20 of the "## L4 plan" comment on #1129 (24 and 25 for tests and the public repo). Serves witness check W5.

## 1. Scope pins
1. `playwright-core` is pinned to exactly `1.58.2` in `package.json`, and `package-lock.json` agrees. The lock on `main` is also out of sync with `package.json` since #1125 (version 2.1.0 against 2.2.0, `engines` missing); the pin fixes that too (tech lead ruling 3).
2. A committed patch under `patches/`, applied at install, makes Playwright's one Chromium `Network.enable` call send `maxTotalBufferSize: 1048576` and `maxResourceBufferSize: 1048576`. The call is in `lib/server/chromium/crNetworkManager.js` (line 81 in 1.58.2).
3. Patch mechanism: `patch-package`, pinned exactly, run from `postinstall` (ruling 2). The patch file is committed, `npm ci` applies it, a patch that cannot apply fails `npm ci` with a message that names the patch, and nothing in `node_modules` is edited by hand. The ADR says why.
4. One function, `checkNetworkBufferCap()`, decides whether the cap is present (installed version, and every `Network.enable` send under `lib/server/chromium/`). The server's start line and the static test both import it.
5. The start line carries the cap state as a short field, `buffer cap 1 MB: present` or `buffer cap 1 MB: MISSING`. HTTP mode: the existing `chrome-mcp: serving every session ...` line. Stdio mode: a new `chrome-mcp: serving over stdio ...` line (stdio had none). The Teams block start line (#1147) is left alone. #1131 extends this line with its time limits (decision 20).
6. Tests: a static test that never skips anywhere; a browser test on a throwaway headless Chromium on its own profile, at most one browser, that does not skip in CI (it finds a browser the way `test/teams.test.js` does, `CHROME_BIN` in CI). The suite keeps `--test-concurrency=1`.
7. The repo is public: no client names, private paths or real URLs in code, tests or docs. Test responses are served from 127.0.0.1.
8. Docs: ADR 0004, a README note, a PROGRESS.md entry.
9. Not in this L5: tab ownership and lifetimes (#1131), the rewrite onto a client that attaches only to its own tabs, any change to what a tool does.

## 2. Acceptance criteria

Criteria 1 to 10 are the ten criteria of the #1130 comment "## Acceptance criteria", verbatim in the bold part.

Pass 1: the cap is installed and guarded
1. **Given a fresh `npm ci`, when the install finishes, then Playwright's Chromium `Network.enable` call sends `maxTotalBufferSize: 1048576` and `maxResourceBufferSize: 1048576`.**
   - Testability: false if, after `npm ci` in a fresh copy of the repo, `crNetworkManager.js` sends `Network.enable` without both limits. Witnessed in the file under `node_modules` of that fresh copy and in the static test. Fixtures: a fresh clone in a temporary folder. Environment: Node 22 or later, registry access for `npm ci`. Setup: none. Derived from: #1130 body, scope, second bullet.
2. **Given the patch cannot apply, when `npm ci` runs, then the install fails with a message that names the patch.**
   - Testability: false if `npm ci` exits 0 with a patch that does not apply, or fails without naming `playwright-core+1.58.2.patch`. Witnessed in the exit code and output of `npm ci` in a fresh copy whose patch has been corrupted. Fixtures: a fresh clone with the patch file altered. Environment: as criterion 1. Setup: none. Derived from: #1130 body, scope, second bullet; tech lead ruling 2.
3. **Given `package.json`, when it is read, then `playwright-core` is pinned to exactly 1.58.2, and the lock file agrees.**
   - Testability: false if the version string is a range, is not `1.58.2`, or if `package-lock.json` (root entry, `node_modules/playwright-core` entry, and the package version and `engines`) disagrees with `package.json`. Witnessed in the static test and `npm ci` accepting the lock. Fixtures: the repo's own files. Environment: none. Setup: none. Derived from: #1130 body, scope, first bullet; tech lead ruling 3.
4. **Given an installed `playwright-core` of another version, or a `Network.enable` send under `lib/server/chromium/` without both limits, when the static test runs, then it fails.**
   - Testability: false if the check returns `present: true` for a copy of playwright-core with another version, with a send that has no limits, one limit only, a different limit, or a `Network.enable` use the check cannot read. Witnessed in the static test, which runs the check on temporary copies of the library layout. Fixtures: temporary folders holding a `package.json` and a `lib/server/chromium` file. Environment: none. Setup: none. Derived from: #1130 body, scope, third bullet.
5. **Given CI, when it runs, then the static test runs and is never skipped.**
   - Testability: false if the static test file has any `skip`, `todo` or condition that can skip it, or if CI's test step does not run it. Witnessed in the CI log of the PR (the static test's cases show as passed, none skipped) and in a source check inside the test. Fixtures: none. Environment: GitHub Actions `ubuntu-latest`. Setup: none. Derived from: #1130 body, scope, third bullet.

Pass 2: the cap works on a real browser
6. **Given a throwaway headless Chromium and Playwright connected over CDP, when a page loads a response over 1 MB, then Playwright cannot read that body back.**
   - Testability: false if `response.body()` returns the bytes of a response over 1 MB. Witnessed in the browser test: a local page on 127.0.0.1 fetches a response over 1 MB, and the Playwright response's body read fails. Fixtures: a local HTTP server on 127.0.0.1 serving a body over 1 MB, a headless browser on its own temporary profile and a free port. Environment: a headless Chromium (`CHROME_BIN` in CI, the Playwright cache on the Mac); never port 9222. Setup: none. Derived from: #1130 body, why, and the spike's `prove-small-buffer.mjs` (a body over the buffer is unreadable).
7. **Given the patch is removed, when the browser test runs, then it fails. The developer's report shows the run with the patch and the run without it.**
   - Testability: false if the browser test passes with `crNetworkManager.js` in its unpatched state. Witnessed in two recorded runs of the browser test: patched passes, unpatched fails. Fixtures: as criterion 6. Environment: as criterion 6. Setup: the unpatched run restores the original file with `patch-package --reverse`, then re-applies. Derived from: #1130 body, scope, fourth bullet.

Pass 3: the start line and the diff
8. **Given the server starts, when it writes its start line, then the line says whether the cap is present, from the same check as the static test.**
   - Testability: false if the start line (HTTP and stdio) has no `buffer cap 1 MB: present` or `MISSING` field, if the field disagrees with the check, or if the line does not import its answer from the function the static test uses. Witnessed in the stderr of spawned servers: present on the real install, MISSING on a copy where the patch is absent (through the check's directory argument), and in a test that imports the one function from `index.js`. Fixtures: spawned servers with a dead CDP endpoint. Environment: none needed (no browser connection is made at start). Setup: none. Derived from: #1130 body, scope, fifth bullet; #1129 decision 20.
9. **Given the change, when the diff is read, then no file in node_modules was edited by hand, and no chrome-mcp tool reads a response body.**
   - Testability: false if the diff touches `node_modules`, or if `index.js` reads a page response body (`.body()`, `.text()` or `.json()` on a Playwright response, `Network.getResponseBody`). Witnessed in `git diff` of the PR and a source test over `index.js`. Fixtures: none. Environment: none. Setup: none. Derived from: #1130 body, why (last bullet).
10. **Given the existing tests and #1125's, when they run with the new ones, then all pass.**
    - Testability: false if any test in the suite fails. Witnessed in `CDP_ENDPOINT=http://127.0.0.1:9 npm test`. Fixtures: as above. Environment: a throwaway headless browser. Setup: none. Derived from: #1130 body, scope; #1129 decision 24.

Also required (checked by reading the diff): ADR 0004 (why `patch-package`), a README note, a PROGRESS.md entry, and nothing in the repo that names a client or a private path.

## 3. Witness check
W5 on the L4 plan, run by the separate witness on the server running the reviewed head (a second server on a copy for the install and start-line checks; the live-server check waits until the reviewed head runs there). Not run by the builder.

## 4. Source list
- Jarvis #1130, body and the comment "## Acceptance criteria" (criteria 1 to 10 verbatim, with Given/When/Then kept and Testability added).
- Jarvis #1129, comment "## L4 plan (3 Dec 2026)", decisions 18 to 20, 24 and 25.
- Jarvis #1129, comment "## Tech lead: build order and rulings (3 Dec)", rulings 2.1 (ADR numbers).
- Tech lead rulings for #1130 (ADR 0004, patch mechanism, lock fix, test script and CI, deploy from a fresh clone).
- Spike #1109, "## Round 2: the long-term fix", section 7, stage 1b, and the round 1 buffer test (`spike/prove-small-buffer.mjs`).
- ADR 0003 and #1147's start-line tests (the line this L5 extends).
