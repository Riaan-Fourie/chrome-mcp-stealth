# Builder's witness, #1131 (not the verdict)

Run by the developer on 3 Dec 2026, on the Mac. A server started from this branch on a throwaway port, against a
throwaway headless browser on its own profile and port (never port 9222), with short limits: tab idle 60 s, blank
idle 30 s, disconnect after 30 s. The page list was read from the browser itself. Full transcript, with every
server log line: `builders-witness-run.txt`. Script: a scratch file driving MCP clients over HTTP, not committed.

- W8 in miniature: a session connected and listed 11 tools. The page list was the same 5 seconds later, and the
  server had not even connected to the browser.
- W1: A's first call, `chrome_tabs new` with a URL, added exactly one tab. A then opened a second tab and a popup
  (a `target=_blank` click); B opened one. A's DELETE closed A's three tabs in 103 ms; B's tab and the browser's
  own page stayed. One log line per tab, host only, and one session end line.
- W2: B opened tabs until it would hold 6. It holds 5. The one used least recently (`tag=B-one`) closed, and the
  result of the sixth `chrome_tabs new` starts with "Tab closed because this session holds at most 5 tabs. It was
  on ... (Titled B-one)."
- W3: C opened a page and went silent; D opened a page and its client went with no DELETE; E called
  `chrome_tabs new` with no URL. At the minute check after 30 s, E's blank tab closed (t+60 s). At the one after
  60 s, C's and D's closed (t+120 s). C's next `chrome_snapshot` returned only the note "Tab closed after 1 minute
  without a call. It was on .../titled?tag=C-silent (Titled C-silent). To go back, call chrome_navigate with that
  URL." C's `chrome_navigate` there opened a new tab on it.
- W4: after C's DELETE the server owned nothing. 30 s later it logged "disconnected from Chrome (no owned tab for
  30 seconds)", and `lsof` on its pid showed no connection to the browser's port. F's next call reconnected and
  worked; `lsof` then showed 1 connection.
- Stop: SIGTERM with F's tab open. The tab closed, the server exited 13 ms later with code 0, and its
  `owned-<pid>.json` was gone.
- Start line: `... buffer cap 1 MB: present, tab idle 1 minute, blank idle 30 seconds, cap 5 tabs per session,
  disconnect after 30 seconds, state dir <temporary state dir>)`.

Also on disk: `full-suite.txt` (`CDP_ENDPOINT=http://127.0.0.1:9 npm test`: 210 tests, 208 pass, 0 fail, 2
skipped, the two `test/http.test.js` cases that need a real Chrome on 9222, skipped before this change too) and
`mutations.txt` (three changes to `index.js`, each failing exactly the test meant to catch it).

Not witnessed by the builder: the live server on 3140, the 3149 copy with the witness's limits, the Teams block
on the live server, and CI on Ubuntu (see the PR checks).
