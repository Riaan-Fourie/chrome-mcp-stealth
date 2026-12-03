# 0004 - Cap Playwright's network buffer at 1 MB, with a committed patch

**Status:** accepted (Jarvis #1130).

## Context

Playwright enables Chromium's network domain with one call, `Network.enable`, and sends no limits. Chromium
then keeps up to 200 MB of response bodies for each tab, for each DevTools client. A measured uncapped client
added about 95 MB to a tab for 46 MB fetched; a client capped at 1 MB added nothing. chrome-mcp never reads a
response body, so the buffer holds data nothing uses, on every tab, for as long as the tab lives.

Playwright offers no option for these limits. The call is in `lib/server/chromium/crNetworkManager.js` (line 81
in 1.58.2).

## Decision

- **A patch:** `patches/playwright-core+1.58.2.patch` makes that one call send `maxTotalBufferSize: 1048576`
  and `maxResourceBufferSize: 1048576`.
- **`patch-package`, pinned exactly, run from `postinstall` with `--error-on-fail`.** Chosen over a small script
  of our own because it applies and reverses a plain unified diff, the patch file is the review artefact, and it
  is what the tool is for. `--error-on-fail` matters: by default it prints the failure and exits 0, so `npm ci`
  would pass without the cap. With the flag, a patch that cannot apply fails `npm ci` and the output names
  `patches/playwright-core+1.58.2.patch`. It is a regular dependency, not a dev one, so an install that omits
  dev dependencies still applies the patch. Its dependencies add no new audit findings over the ones already
  there.
- **`playwright-core` is pinned to exactly 1.58.2,** in `package.json` and the lock file. The patch is for that
  version only.
- **One check, two users.** `checkNetworkBufferCap()` reads the installed version and every `Network.enable`
  send under `lib/server/chromium/`. The server's start line (`buffer cap 1 MB: present` or `MISSING`) and the
  static test both call it, so a start line and a test can never disagree. A send it cannot read counts as
  not capped.
- **Tests:** a static test that never skips, and a browser test on a throwaway headless Chromium that shows a
  response over 1 MB cannot be read back (and fails without the patch).

## Consequences

- Upgrading `playwright-core` needs a new patch (`patch-package playwright-core` after re-applying the one
  line). Until then the static test fails, and the start line says `MISSING`.
- A fresh clone and the deploy's `npm ci` apply the patch with no manual step. Nothing in `node_modules` is
  edited by hand.
- Playwright cannot read the body of a response over 1 MB, and the browser may drop the body of a smaller
  response once 1 MB in total is held. chrome-mcp reads no response bodies, so no tool is affected. A future
  tool that reads a response body would need this cap revisited.
- The cap applies to the connection chrome-mcp makes. Another DevTools client on the same tab has its own
  buffer, untouched by this.
