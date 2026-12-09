# Builder's witness for #1381 (not the verdict)

Branch `feat/1381-screenshot-css-size`, draft PR #15 into `main`. Recorded by the builder; the tech lead's code
review and the L4 witness take it from here.

## What I saw

1. **The real server over stdio, at ratio 2** (`stdio-run.txt`, the two PNGs): a default shot of an 800x600 window is
   800x600, with `detail: "high"` it is 1600x1200, both as one `image/png` item. `detail: "low"` returns an error
   result that names `detail` and `"high"`. I read both images back: the default is the page at screen size and the
   high one shows the small print legibly.
2. **The new tests, 18, in `test/screenshot-scale.test.js`**: all pass on the branch. Against the unchanged
   `index.js` of `origin/main` 12 fail, including criteria 1, 2, 5, 6 and 9 (`old-code-run.txt`, criterion 10).
3. **Mutations** (`mutation-runs.txt`): 8 one-line changes to the capture code, each caught by at least one test.
4. **CI** on the pushed head `142b2ec`: the `test` job is green, and the new tests ran there (Linux, real Chrome in
   `--headless=new`), not skipped. The `witness declared` job is red by design: the PR body keeps the pending-witness
   marker until a separate session witnesses the work.
5. **The full suite on the Mac** (`suite-run.txt`).

## What I did not see

- **A background tab in headed Chrome.** The server opens its tabs in the background, and a capture of a hidden tab
  is the case a headless test cannot show. Not done. The L4 witness should screenshot a tab the server opened
  (`chrome_navigate` with no tab, or `chrome_tabs new`), on the Mac, in a session started after the merge.
- **The 1710x985 Retina figures** from the issue (about 3420x1970 with `detail: "high"`). The tests use ratio 2 and an
  800x600 window. Not done on the real Mac Chrome.
- **Browser zoom other than 100%.** Not handled and not tested (ADR 0006).
- **A failed capture and the detach.** The code detaches in a `finally` and throws on an empty capture; no test forces
  a failure. For the code review (tracking pin 3).
- **Chrome Stealth's own running server.** Untouched, as the constraints say. It keeps the old behaviour until a
  session starts after the merge.
