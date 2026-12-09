# Builder's witness for #1382 (not the verdict)

Branch `feat/1382-wait-in-call`, draft PR #16 into `feat/1381-screenshot-css-size` (stacked on PR #15, so that the
`witness declared` check and the merge order work out once for the whole L4). Recorded by the builder; the tech
lead's code review and the L4 witness take it from here.

## What I saw

1. **Real tool results from the branch** (`witness-run.txt`): the server's own functions, one session over an
   in-memory MCP transport, a throwaway headless Chromium and a local site.
   - Navigate with `waitFor` on an element that shows 1500 ms after load took 1866 ms and returned the usual three
     lines plus `Found: #late`. The page then showed the element visible. The same navigate with no `waitFor` took
     12 ms and the element was not yet in the page.
   - Click with `waitFor` on a panel that shows 1000 ms after the click took 1402 ms, clicked once, and returned
     `Clicked:`, `URL:`, `Mode:` and `Found: #panel`. A click on a link with `waitFor` on an element of the next
     page returned the new page's address and `Found: #slow`.
   - `settleMs` 1500 took 1526 ms. With `waitFor` and `settleMs` 800 on an element shown at 1000 ms, the call took
     2117 ms.
   - A `waitFor` that never shows returned in 5010 ms (navigate) and 5036 ms (click) with `settleMs` 3000 set and
     not paid. The text is `Error: ` and the call's first line, then `waitFor "#never" timed out after 5000ms: ...`.
     The click had happened once.
   - A selector that is not valid (`##((`) returned in 115 ms with the browser's own parse message. An empty
     `waitFor` and a negative `settleMs` were refused in 1 ms, naming the argument. A blocked domain with both
     arguments returned the usual refusal at once.
   - `settleMs` 60000 took 10045 ms and the result ends `Note: settleMs capped at 10000 (asked for 60000).`
2. **The new tests**, 19 in `test/wait-in-call.test.js`: all pass on the branch, in about 42 seconds.
3. **The same tests against the unchanged `index.js` of `origin/main`** (`old-code-run.txt`): 16 fail, 3 pass.
   Criteria 1-3, 5-13 and 17 all fail, as criterion 18 asks. Criteria 14, 15 and 16 pass there, as they may. Criterion
   4 also fails there, because its test checks the `Found:` line too.
4. **A mutation check of the re-run guard** (`rerun-guard-mutation-run.txt`): with the one-line type check taken
   out of `createMcpServer`, both re-run tests fail (the click is counted twice; the navigate is run again).
5. **The whole suite** (`full-suite.txt`): `CDP_ENDPOINT=http://127.0.0.1:9 npm test`, 251 tests, 249 pass, 0 fail,
   2 skipped. The two skips are the same two that skip before this change (they need Chrome on the agent port,
   which the run never reaches). No existing test file was edited: `git diff a60ec71 HEAD -- test` lists only the
   new file.
6. **Criterion 21**: `git diff origin/main...HEAD -- package.json package-lock.json patches` is empty. A grep of the
   diff and the commit messages for a local home-folder path or a scratch folder finds only the criteria text in
   the two `tracking.md` files, which spells out the path prefixes it forbids.

## What I did not see

- **CI on the final head.** Not recorded in this file, because every push changes it. It is in the PR's checks and
  in the report to the tech lead. The `witness declared` check is red by design until the L4 witness.
- **Headed Chrome, or the shared server.** Never touched, as the constraints say. They keep the old behaviour until a
  session starts after the merge. The L4 witness should run `chrome_navigate` with `waitFor` in a new session.
- **Stealth mode on a stealth-only domain.** The stealth test runs in headless Chromium on a local page. It shows
  both tools wait in stealth mode. It does not show that a wait leaves no trace on a protected site.
- **A real lost connection during the wait.** The tests close the tab from outside, and use a selector whose
  browser error holds a re-run phrase. A cut browser connection is not tested.
- **A Teams refusal with `waitFor`.** Criterion 14 names a blocked domain and a click with no tab, and both are
  tested. The Teams refusal sits on the same early return, before the wait, but no test sends it a `waitFor`.

## Readings and one change of wording

- Scope pin 4 says the error text must not hold the phrases that make `createMcpServer` re-run a call. A selector
  is free text, so the text can hold one. The guard is therefore a type check (`ActionDoneError`) and not a rule
  about wording. The result is the same or stronger: a failed wait is never re-run. ADR 0007 records it.
- The `Found:` line and the clamp `Note:` come at the end of the result, after any `!!` warning lines, so a line
  that was in a fixed place before is still there.
- The address on the `Navigated to` line is read after the wait and the pause only when one was asked for. With
  neither, it is the address read right after the load, as before.
