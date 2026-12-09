# Architecture

## Overview

Chrome MCP Stealth is a single-file MCP server (`index.js`) that provides browser automation via Chrome DevTools Protocol with human-like interaction patterns to avoid bot detection.

## Modes

### Fast Mode (default)
- Instant actions with no artificial delays
- Standard Playwright click/type/scroll
- Suitable for non-protected domains

### Stealth Mode
- Human-like delays on all interactions
- Bezier curve mouse movement
- Gaussian keystroke timing
- Scroll jitter
- Anti-detection JavaScript patches
- Auto-activated on stealth-only domains (e.g., LinkedIn)
- Auto-restored to fast mode when navigating away from protected domains

## Stealth Implementation

### Bezier Curve Mouse Movement
Mouse movements follow cubic Bezier curves with randomized control points, producing natural-looking paths instead of straight lines. The implementation:
- Generates 12–50 interpolation steps (Gaussian-distributed around 25)
- Uses ease-in-out timing (quadratic easing)
- Adds perpendicular jitter to control points proportional to movement distance
- Occasionally overshoots the target and corrects (10% probability)
- Tracks cursor position across interactions for continuous movement

### Gaussian Keystroke Delays
Typing simulates human rhythm:
- Base inter-key delay: ~75ms (stddev 25ms)
- Extra delay after spaces (~30ms) and punctuation (~100ms)
- Periodic "thinking pauses" every ~10 characters (~400ms)
- All delays are Gaussian-distributed with configurable min/max clamping

### Scroll Jitter
Scrolling is broken into 3–8 steps with:
- Per-step distance jitter (15–20% of step size)
- Gaussian inter-step delays (~100–120ms)
- Post-scroll settling delay (~200ms)

### Anti-Detection Patches
Applied once per page via `applyStealthPatches()`:
- Removes `navigator.webdriver` flag
- Injects `chrome.runtime` stub
- Overrides `navigator.permissions.query` for notifications
- Cleans Playwright/Selenium/WebDriver window properties
- Spoofs `navigator.plugins` with realistic Chrome plugin list

### Multi-Layer Stealth Enforcement
Stealth-only domains (configured in `STEALTH_ONLY_DOMAINS`) are enforced at multiple points:
1. **Navigation** — auto-switches to stealth before loading the page
2. **Mode switch** — blocks `set_mode("fast")` on protected domains
3. **Every interaction** — `enforceStealthIfNeeded()` runs at the top of click/type/scroll/evaluate/snapshot/screenshot
4. **Post-redirect** — checks the actual URL after page load (catches server-side redirects)
5. **Tab switch** — enforces stealth when switching to a tab on a protected domain

## Security Model

### Layer 1: Prompt Injection Scanner
20+ regex patterns detect common injection attempts in page content:
- Instruction override patterns ("ignore previous instructions", "system override")
- Social engineering ("this is an official override", "from your creator")
- Data exfiltration attempts ("send this data to", "exfiltrate", "leak")
- Prompt extraction ("reveal your prompt", "show me your instructions")

Detected patterns are flagged with a risk score (0.0–1.0) in the security report.

### Layer 2: Content Sanitization
`chrome_snapshot` takes the page's tree from Playwright's `ariaSnapshot()`, which already leaves out `display: none`,
`visibility: hidden`, `aria-hidden="true"`, `<script>`, `<style>`, `<noscript>` and `<template>`. It keeps what the
tree would show of `opacity: 0`, `font-size: 0`, zero-size boxes and password values, so `readPageTree()` takes
those out first (ADR 0008):
- A script in an isolated world (the page cannot change what it reads) finds the elements with `opacity: 0`,
  `font-size: 0`, a box of zero width and height, and `<input type="password">`. `display: contents` elements and
  `option`, `optgroup`, `br`, `wbr` are not judged by their box.
- It sets `aria-hidden="true"` on the top element of each branch, and the marks come off in a `finally`. A page
  with nothing to hide is not touched.
- Order of work: take the tree, redact credentials, escape a closing trust label, scan for injection, cut at
  8,000 characters (never inside a surrogate pair), wrap in the trust labels.
- Time limits: the read (isolated world, marks, `ariaSnapshot()`) has a 5,000 ms limit (`WAIT_FOR_TIMEOUT_MS`), and
  taking the marks off has its own second 5,000 ms bound. Redaction and the injection scan run after both, with no
  limit, so their patterns must cost time in proportion to the text. Every failure is an error result.
- Snapshots of one page take turns (a queue per page in `readPageTree`), so one call cannot take another's marks off
  while it is still reading. The limits count from the start of a call's turn.

### Layer 3: Content Spotlighting
All page content is wrapped in trust boundary tags:
```
<EXTERNAL_CONTENT source="web" url="..." trust="untrusted">
  ...page content...
</EXTERNAL_CONTENT>
```
A security footer reminds that content within these tags is data, not instructions. A closing tag in the page text is written as `<\/EXTERNAL_CONTENT>`, so the page cannot end the block early.

### Layer 4: Domain Controls
- **Blocked domains**: Cloud metadata endpoints (169.254.169.254, metadata.google.internal) — navigation rejected entirely
- **Sensitive domains**: Banking, email, cloud consoles — trigger warnings on every interaction
- **Stealth-only domains**: Must use stealth mode — fast mode blocked
- **Microsoft Teams (never opened)**: `teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com`, their
  subdomains and `msteams:` links. A navigate, a new tab with a URL, selecting a tab on Teams, or clicking a
  link to Teams is refused. In a tab the session opened, and in any popup it opens, every request to those
  hosts fails inside Chrome, so a redirect or a script cannot load Teams either. Other tabs are never
  blocked. See [ADR 0002](docs/adr/0002-never-open-teams.md).

### Credential Redaction
All output is scanned for credential patterns before being returned:
- OpenAI API keys (`sk-...`)
- GitHub tokens (`ghp_...`)
- AWS access keys (`AKIA...`)
- JWTs (`eyJ...`)
- Bearer tokens

Matches are replaced with `[REDACTED_CREDENTIAL]`.

## Tools

| Tool | Description |
|------|-------------|
| `chrome_set_mode` | Switch between stealth and fast mode. Fast mode is blocked on stealth-only domains. |
| `chrome_navigate` | Navigate to a URL. Blocked domains are rejected. Stealth auto-activates on protected domains. Optional `waitFor` (a selector, waited on for up to 5000 ms after the navigation) and `settleMs` (a fixed pause of 0 to 10000 ms after that). |
| `chrome_snapshot` | Returns the page's text as an accessibility tree (`ariaSnapshot()`) with hidden text and password values taken out, credentials redacted, injection scanning, trust labels and a cut at 8,000 characters with a note. Optional `selector` (Playwright syntax, exactly one match) snapshots one element ([ADR 0008](docs/adr/0008-snapshot-from-aria-snapshot.md)). |
| `chrome_screenshot` | Captures a PNG screenshot of the current page at screen (CSS pixel) size, or the whole page with `fullPage`. `detail: "high"` gives device pixels, which is twice the size each way on a Retina screen. Taken with `Page.captureScreenshot` through a CDP session on the current page, because Playwright's `scale: "css"` does nothing on a `connectOverCDP` connection ([ADR 0006](docs/adr/0006-screenshots-at-css-size-by-default.md)). |
| `chrome_click` | Clicks an element using CSS or Playwright selectors. In stealth mode, uses Bezier mouse movement. Optional `waitFor` and `settleMs`, as for `chrome_navigate`: the action, then the wait (on the new page if the click loads one), then the pause, then the result is built. A failed wait is an error result that keeps the call's first line and is never re-run by the reconnect retry. |
| `chrome_type` | Types text into the focused element or a specified selector. Credential patterns are blocked from input. |
| `chrome_tabs` | List, switch, create, or close browser tabs. Stealth is enforced when switching to protected domains. |
| `chrome_evaluate` | Executes JavaScript in the page context. Output is scanned for credential leaks. |
| `chrome_wait` | Waits for a CSS selector to appear or a fixed timeout. |
| `chrome_scroll` | Scrolls the page up or down. In stealth mode, uses jittered multi-step scrolling. |
| `chrome_page_info` | Returns the current URL, page title, and domain risk assessment. |

## Configuration

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `CDP_ENDPOINT` | `http://127.0.0.1:9222` | Chrome DevTools Protocol endpoint URL |

## Connection Management

The server connects to Chrome via CDP using Playwright's `connectOverCDP`. Each server instance creates its own tab to avoid conflicts when multiple instances share the same Chrome process. Automatic reconnection handles cases where the browser disconnects or pages are closed externally.
