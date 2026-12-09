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
- The read has a 5,000 ms limit (`WAIT_FOR_TIMEOUT_MS`, from ADR 0007): the isolated world, the marks and
  `ariaSnapshot()` together. A selector that matches nothing, and a page too slow to read, give a timeout error,
  not a partial snapshot. Taking the marks off has its own, second 5,000 ms bound. Redaction, the closing-label
  escape and the injection scan run after both and have no time limit, so they must cost time in proportion to
  the text (see the scan bullet below). A call can therefore take up to about 10,000 ms before the scan.
- A read that loses the race against its limit is cancelled. It sets a flag, and a read still waiting for its
  isolated world sends no marks when the world arrives. Without the flag, cleanup took a call with no world yet
  for a clean one and detached, and a world that answered before the detach finished got its marks sent and never
  removed. A page that is frozen is written for (the unmark is queued behind the mark, and the CDP session stays
  attached if it did not finish) but no test freezes one.
- Snapshots of one page take turns. Tool calls are not serialized per session, and a client can send two
  `chrome_snapshot` calls at once. With the marks shared, the second walk skips an element the first call marked
  and records nothing for it, and the first call's cleanup then takes the mark off while the second call is still
  reading: the second result holds a password value and hidden text. So `readPageTree` keeps a queue per page (a
  `WeakMap` from the page to the tail of its chain), and a call starts its read when the one before it has
  finished, marks off included. The page object is shared by every session (one browser connection), so the queue should also
  cover two sessions on one tab. No test uses two sessions. The limits above count from the start of a call's turn, not from the moment it was made. A snapshot
  that waits behind another takes longer than 5,000 ms in total, and a hung page makes a queue of snapshots wait
  one after another (each is bounded by its own two limits). A count of marks per element, kept in the isolated
  world, would let snapshots run together. It was left out: it depends on the browser handing every call the same
  isolated world, which was not checked, and the queue needs nothing from the browser.
- The injection patterns run on the whole tree, and one tree line is one paragraph, so one hostile line can be
  hundreds of kilobytes. A pattern whose cost grows with the square of the line is a way for a page to stall the
  one server process that every session uses. Two patterns had that shape, and both are rewritten so the cost is
  in proportion to the length: `navigate to ... and send` has a gap of 5 to 200 characters that starts and ends
  with a character that is not white space (the gap and the white space around it can no longer be split in many
  ways), and `claude, please` uses `\s*(?:,\s*)?` where it had `\s*,?\s*`. A test times each of them on a line
  of hundreds of kilobytes, and one test times every pattern in the list on repeated shapes.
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
- The temporary `aria-hidden` is also written on stealth-only domains. `chrome_evaluate` refuses a page write
  there (Layer 6, a paste signature), and the snapshot's mark is not a paste, so nothing blocks it. It happens only
  when the page has something to hide, and the page can read nothing from the isolated world. But the page's own
  script can see the attribute change.
- A page's `MutationObserver` can strip the marks as they are set. A page that removes `aria-hidden` the moment
  it appears leaves the text it hid with `opacity: 0`, `font-size: 0` or a zero-size box in the snapshot, and a
  password value too. This is a bounded bypass: the text is only what the page's own styles hide, the credential
  redaction and the injection scan still run on it, and text moved off screen is not stripped by any rule here.
  It is a known limit of using a mark on the page to steer `ariaSnapshot()`, and no test covers it.
- A zero-size box that holds visible overflow is left out, as before. Text moved off screen is not stripped (it
  never was), and the content of an iframe is not in the tree: Playwright shows only the frame.
- The injection patterns now scan the whole tree, not a short list. Before the fix round, `navigate to ... and
  send` cost the square of a long line: a probe on a throwaway line of repeated `navigate to` text took 0.7 to
  1.4 seconds for 72,000 characters, and a line of `navigate to` followed by 4,000 spaces took 89 seconds. The
  `claude, please` pattern had the same shape on white space (50 ms for 4,000 spaces). Both are bounded now (see
  Decision). The bound on the gap means that a gap of more than 200 characters between `navigate to` and
  `and send` is no longer flagged.
