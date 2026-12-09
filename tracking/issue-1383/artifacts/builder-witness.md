# Builder's witness for #1383 (not the verdict)

Branch `feat/1383-snapshot-real-tree`, draft PR #17 into `feat/1382-wait-in-call` (stacked on PR #16, which carries #1381),
so the `witness declared` check and the merge order work out once for the whole L4. This branch merged #1382's reviewed head
(f49f38f, merge f3be0f6) for Pass 0; it did not merge origin/main again. Recorded by the builder; the tech lead's code
review and the L4 witness take it from here.

## What I saw

1. **Real tool results from the branch**, through the server's own functions (one session over an in-memory MCP transport, a
   throwaway headless Chromium, a local site). Sample, on a small issue-shaped page: `chrome_snapshot` returned the `Page:` and
   `URL:` lines, the opening label, then `- banner:`, `- main:` with `heading "Issue title" [level=1]`, a paragraph, a link with
   its `/url:`, `code: x = run()`, list items with checkbox state, `textbox "Title field": v`, `button "Go"`, then the closing
   label and the footer. Text hidden by `opacity: 0` and by a zero-size box, and a password field, were not in it.
   - A selector that matches nothing returned `Error: chrome_snapshot: timed out after 5000ms: no element matched selector "#nope"
     in that time, or the page was too busy to read. ...` after about 5.3 s (the test measures 4,900 to 8,000 ms).
   - A selector that matches two elements returned `Error: chrome_snapshot: selector "li" matched 2 elements, and chrome_snapshot
     needs exactly one. ...` in about 30 ms. `##((` returned the browser's own parse message and `(selector "##((")`.
2. **The new tests**: 24 in `test/snapshot-tree.test.js`, all pass on the branch, in about 15 seconds (one of them waits the full 5 s
   for a selector that matches nothing). They cover criteria 1 to 20, the closing-label ruling, a wrong-type `selector`, and three extra checks on the
   hidden-text mechanism: no lasting mark on the page (the page's html is identical after a snapshot, and after a failed
   one; an old `aria-hidden="false"` is back), the password field keeps its value, and a page that replaces its own
   `getComputedStyle` and `getBoundingClientRect` still cannot keep its hidden text in.
3. **The same tests against the unchanged `index.js`** (`old-code-run.txt`): 23 fail, 1 passes. Every criterion that must fail
   there (1-9, 12, 14, 15, 17, 20) does. 10 passes there, as the criterion says. 11 and 16 fail there too (see the file).
4. **Mutation runs** (`mutation-runs.txt`): the four the criterion names each fail the test named for them and no other: a
   plain `slice(0, 8000)` (10), a cut before redaction (11), no password handling (16), no hidden-text handling (17). Five
   more (nothing marked at all; marks made in the page's own world; marks never taken off; no closing-label escape; the 5 s
   limit raised to 60 s) each fail only the tests that follow from them.
5. **The whole suite** (`full-suite.txt`): `CDP_ENDPOINT=http://127.0.0.1:9 npm test`, run twice on the branch (the second on
   `e4aed7f`, which differs from the first only in docs) while the Mac's load average was 50 to 110 from other work. All 24
   new tests passed both times. Run 1: 268 tests, 264 pass, 2 fail, 2 skipped. Run 2: 268 tests, 263 pass, 3 fail, 2 skipped.
   The failures are existing timing tests, all under load, none touching `chrome_snapshot`:
   - `tab-owners` criterion 2 (a popup joins its owner before its first request) failed in run 1. It fails about half the time
     here on the unchanged #1382 head too: 3 of 6 base runs, 2 of 6 branch runs.
   - `teams` "clicking a link to Teams in the session's tab" (a fixed 800 ms pause after a `window.open`) failed in run 1 (stdio
     mode) and run 2 (both modes). Run alone, twice each: the unchanged head failed once, the branch failed once.
   - `tab-lifecycle` criteria 5 to 9 failed in run 2 with "timed out after 20000 ms waiting for the start line": the spawned
     server did not print its start line in 20 s on the loaded Mac. It passed in run 1 and when run alone (11 tests, 11 pass, with the load average at 107).
   The no-tab snapshot assertions this L5 must leave alone (`tab-owners` line 184, `tab-lifecycle` lines 161 and 347) passed in
   run 1 and were not edited (`git diff f3be0f6 HEAD -- test` lists only the new file and `stealth.test.js`). The two skips are
   the two that skip before this change (they need Chrome on the agent port). **So the suite is not clean on this Mac under
   this load; it is clean in CI**, twice (item 6).
6. **CI**: `test` is green on the push run and the pull request run, for `d4cce29` and for `e4aed7f` (the head before this file was
   added; the final head is in the report). `witness declared` is red by design until the L4 witness.
7. **Criterion 24**: `git diff origin/main...HEAD -- package.json package-lock.json patches` is empty. A grep of the diff for a
   local home-folder path, a scratch folder or a literal token finds only the criteria text in the `tracking.md` files, which
   spells out the prefixes it forbids. No token is written whole in any file: the tests build it at run time.
8. **A real public page** (`live-page-probe.txt`): one read-only snapshot of this repository's own public pull request page, in
   a throwaway headless browser. 5 elements were marked, all hidden on the page; no visible text was lost; the page was the
   same before and after; the snapshot took 60 to 96 ms.
9. **Two measurements of risk** (`scan-timing.txt`, `large-page-timing.txt`): see "Concerns" in the report. The scan of a long
   line was quadratic for one pattern (fixed in fix round 1, at the end of this file); a page of 160,000 elements takes up to about 4.3 s of the 5 s.

## What I did not see

- **A headed Chrome, or the shared server on port 3140.** Never touched, as the constraints say. New sessions pick the change
  up after the merge. The L4 witness should run `chrome_snapshot` on a real issue page in a new session.
- **A real GitHub issue page.** Only the repository's pull request page (read-only, anonymous) and a local page shaped like an
  issue. A page behind a login, a page with a very large comment thread and a page in a signed-in profile are not seen.
- **Stealth mode on a stealth-only domain.** The snapshot sets `aria-hidden` for a moment on hidden elements. On a stealth-only
  domain that is a write to the page from automation, and `chrome_evaluate` refuses writes there. No test runs a snapshot on
  such a page. This needs the tech lead's decision, not a test.
- **A page whose main thread is frozen.** The 5 s limit and the cleanup are written for it (the unmark is queued behind the mark
  and the session stays attached if it does not finish), but no test freezes a page.
- **Concurrent snapshots of one tab from two sessions.** One session's unmark could land inside the other's snapshot. Fixed in fix
  round 1 for calls on one page object (a queue per page); a test fires four calls from one session, none from two sessions.
- **Iframes and off-screen text.** Out of this L5 (scope pin 13). Neither is changed here.

## Readings and one change of wording

- Scope pin 5 says to scan all of the redacted text. I did, and that is what exposes the long-line cost. I did not bound it:
  the pin is a reading the tech lead made, and the bound (a shorter scan, or a bounded pattern) is a design choice. The tech lead
  ruled in the review: bound the patterns. Fix round 1 did.
- A password field is left out of the tree, not shown with an empty value: setting its value to empty would clear the browser's
  autofill mark, which is a lasting change. The label next to it still shows.
- Criteria 11 and 16 are stricter than their text: each also checks that the text around the secret is in the result, so the
  absence check cannot pass when nothing is shown. They fail on the old code for that reason. The criteria text said they pass.
- The `font-size: 0` rule strips the whole branch, as the old walker did. A container with `font-size: 0` whose children set
  their own size loses those children. A native checkbox hidden with `opacity: 0` behind a styled label loses its checked state.
  ADR 0008 lists both.
- The 5,000 ms limit is the `WAIT_FOR_TIMEOUT_MS` constant #1382 defined. There is no second constant.

## Fix round 1 (after the review of a5790c4)

Findings fixed: Important 1 (two snapshots of one tab at once), Important 2 (the injection scan on a very long line), Minor 1 (a
read that loses its limit while its world is being made), Minor 5 (docs said one 5,000 ms limit covers the whole call), and the
two ADR consequences the tech lead asked for (the mark on stealth-only domains; a page's `MutationObserver` stripping the marks).

1. **Concurrent snapshots.** `readPageTree` keeps a queue per page (`WeakMap` from the page to the tail of the chain). New test
   "snapshots of one tab at the same time never show the password value": four calls together on the login page (no selector,
   `#login`, none, `form`), two rounds, each held back by a different amount so the last one reads after the first call's marks
   are off. Passes on the branch; fails with the queue removed (the password value is in a result).
2. **Cancelled read.** A `cancelled` flag is set when the race is lost, before cleanup looks at the world, and the read checks it
   before it creates the world and before it sends the marks. New test "a read that loses its time limit while its world is
   still being made leaves no mark behind": the reply that makes the world is held back to 5.3 s and the detach is slowed by 1 s,
   so the reply lands while the session is attached. Passes on the branch; fails with either check removed, and with the flag
   never set.
3. **The scan.** `navigate to ... and send` now has a gap of 5 to 200 characters that starts and ends with a character that is not
   white space. `claude, please` is `\s*(?:,\s*)?` instead of `\s*,?\s*` (same matches). Probe before the fix: `navigate to` and
   4,000 spaces took 89 s (a worse shape than the one the review measured); `claude` and 4,000 spaces took 50 ms. After: see
   `scan-timing.txt`, 700 KB lines take 5 to 45 ms. Every other pattern in the list was probed on 12 shapes at 200 KB; none took
   more than 5 ms. New tests: seven long lines of about 600 KB each (under 1 s, no warning), one test that times every pattern of
   the list on repeated shapes in a worker thread, one that checks the rewritten patterns still flag their phrases, and one
   page with a 480 KB line through `chrome_snapshot`. Each fails (the worker stops the scan and names the pattern) with the
   old pattern put back.
4. **Docs.** README, ARCHITECTURE, PROGRESS and ADR 0008 now say: the read has a 5,000 ms limit, taking the marks off has a second
   one, redaction and the scan have none; snapshots of a page take turns and the limits count from the start of a turn; and the
   two consequences above.
5. **The suite**: `CDP_ENDPOINT=http://127.0.0.1:9 npm test` on the branch head `e48b5ae`: 280 tests, 278 pass, 0 fail, 2 skipped
   (the two that need Chrome on the agent port), about 230 s (`full-suite-fix-round-1.txt`). The Mac's load average was 12 to 20.

Not seen: two sessions on one tab (the queue is keyed by the page object, which one browser connection shares; no test uses two
sessions), a frozen page, and a page whose script strips the marks as they are set (the ADR records it as a bounded bypass).
