# 0008 - The snapshot is Playwright's ariaSnapshot, with hidden text and password values taken out first

**Status:** accepted (Jarvis #1383).

## Context

`chrome_snapshot` called `page.accessibility.snapshot()`. In Playwright 1.58.2 `page.accessibility` does not
exist, so the call always threw. A `catch` then returned `extractSafePageText()`: a list of links, buttons,
headings and images, cut at 200 lines, with no paragraph text at all. The catch hid the failure, and the tool
looked as if it worked. A snapshot of an issue page had its title and links but none of its text.

`locator("body").ariaSnapshot()` returns the real tree. It also drops two protections the old path had. A probe
on a throwaway headless Chromium (Playwright 1.58.2) put one sentinel string in each kind of hidden text:

| Text | In the `ariaSnapshot()` output |
|---|---|
| `display: none`, `visibility: hidden`, `aria-hidden="true"`, text inside `<script>`, `<style>`, `<template>` | not there |
| `opacity: 0`, `font-size: 0`, a box of zero width and height | there |
| the value of an `<input type="password">` | there |

The README and ARCHITECTURE promise that hidden elements are stripped, and the old path never printed a field's
value. Once every paragraph reaches the model, text hidden with `opacity: 0` or `font-size: 0` would reach it
too. A browser can also put a saved password in a field. The tech lead ruled on 9 Dec 2026 (Jarvis #1383) that
the protection stays and that the mechanism is the builder's, with no lasting mark on the page.

## Decision

- The tree comes from `page.locator(selector || "body").ariaSnapshot({ timeout })`. The new optional argument
  `selector` is a Playwright selector, the same kind `chrome_click` takes. It must match exactly one element.
- Before the snapshot, a script in an isolated world (the pattern of ADR 0006) walks the page and finds the
  elements to leave out: `opacity: 0`, `font-size: 0`, a box of zero width and height, and
  `<input type="password">`. It sets `aria-hidden="true"` on the top one of each branch. Playwright already
  leaves out an `aria-hidden` subtree, so nothing else is needed. The script runs in an isolated world so a page
  that redefines `getComputedStyle` or `getBoundingClientRect` cannot say that its own text is visible.
- The marks come off in a `finally`, whatever the snapshot did. Each element goes back to the `aria-hidden`
  value it had before (none, or another value). An element whose `aria-hidden` the page changed meanwhile is left
  alone. A page that needs nothing hidden is not touched at all.
- Two kinds of element are not judged by their box: `display: contents` (it has no box of its own) and
  `option`, `optgroup`, `br` and `wbr` (a closed `<select>` gives its options a zero box). Hiding them would
  remove real content.
- The order is: take the tree, redact credentials in all of it, escape any closing trust label, scan all of the
  text for injection, cut at 8,000 characters (never inside a surrogate pair), then wrap in the trust labels. So
  a credential at the cut is never half shown, and an injection phrase past the cut still raises the warning.
  The cut adds a note outside the labelled block with the length kept, the full length and a hint to use
  `selector`.
- A literal `</EXTERNAL_CONTENT>` in page text is written as `<\/EXTERNAL_CONTENT>`, in any case, so a page
  cannot close the untrusted block early.
- One 5,000 ms limit (`WAIT_FOR_TIMEOUT_MS`, from ADR 0007) covers the whole call. A selector that matches
  nothing, and a page too slow to read, give a timeout error, not a partial snapshot. Taking the marks off has its
  own 5,000 ms bound. A page that is frozen is written for (the unmark is queued behind the mark, and the CDP
  session stays attached if it did not finish) but no test freezes one.
- Any failure is an error result: no match, more than one match, a selector that is not valid, a lost page. The
  `catch` that returned a different kind of content is gone. `extractSafePageText` and `getAccessibilityTree`
  are deleted with their tests; git keeps them.

## Consequences

- A bare `chrome_snapshot` now returns far more than before, up to 8,000 characters. That is the purpose of the
  change. A longer page is read in parts with `selector`.
- A password field is left out of the tree, not shown with an empty value. Changing its value to hide it would
  clear the browser's autofill state, which is a lasting mark. Its label text still shows.
- The rules strip a whole branch. A container with `font-size: 0` (an old trick to remove gaps between
  inline blocks) hides its children even when they set their own size. A native checkbox hidden with
  `opacity: 0` behind a styled label is left out, so its checked state is not shown. Both were true of the old
  path as well.
- A page that watches its own attributes (a `MutationObserver`) sees `aria-hidden` set and removed during a
  snapshot, but only when something on it was hidden. The page can read nothing from the isolated world.
- A zero-size box that holds visible overflow is left out, as before. Text moved off screen is not stripped (it
  never was), and the content of an iframe is not in the tree: Playwright shows only the frame.
- The injection patterns now scan the whole tree, not a short list. One pattern, `navigate to ... and send`,
  backtracks badly on a very long line with many `navigate to` in it. A probe on a throwaway line of repeated
  `navigate to` text (two runs): 18,000 characters took about 50 ms, 36,000 took 175 to 250 ms and 72,000 took 0.7
  to 1.4 seconds, so the cost grows with the square of the line. A hostile page with one paragraph of a few hundred kilobytes could hold the
  server for minutes. This change does not bound it; the pattern or the scanned length has to.
