# Builder's witness, #1130 (not the verdict)

Run by the developer on 3 Dec 2026, on the Mac, against throwaway headless browsers only (never port 9222).

- Install: a fresh clone of the branch, `npm ci`, applies the patch; line 81 of `crNetworkManager.js` sends both 1 MB limits. See `fresh-clone-install-and-start-line.txt`.
- Broken patch: `npm ci` exits 1 and names `patches/playwright-core+1.58.2.patch`. See `npm-ci-with-a-broken-patch.txt`.
- Browser: a response of 3 MB served from 127.0.0.1 cannot be read back with the patch (test passes), and is read back without it (test fails). See `browser-test-with-and-without-patch.txt`.
- Start line: `buffer cap 1 MB: present` in HTTP and stdio; `MISSING` with the patch reversed. See `fresh-clone-install-and-start-line.txt`.
- Suite: `CDP_ENDPOINT=http://127.0.0.1:9 npm test`: 187 tests, 185 pass, 0 fail, 2 skipped (the two `test/http.test.js` cases that need a real Chrome on 9222, skipped before this change too). See `full-suite.txt`.

Not witnessed by the builder: the live server, and CI on Ubuntu (see the PR checks).
