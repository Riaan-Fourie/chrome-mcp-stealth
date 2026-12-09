# 0007 - A failed wait after an action is never re-run

**Status:** accepted (Jarvis #1382).

## Context

`createMcpServer` runs a tool call again, once, after a reconnect, when the error text holds "has been closed",
"Target closed", "ECONNREFUSED" or "disconnected". That is safe for a call that only reads. It is not safe for a
call that has already acted: a second run clicks, or navigates, a second time.

`chrome_navigate` and `chrome_click` now take `waitFor`, a selector to wait for after the action. A failed wait
is an error that comes after the action ran. Its text names the selector the caller gave, and a selector is free
text: `text=disconnected` is a sensible thing to wait for. The browser's own message for a lost page also holds
"has been closed". So a text that avoids the four phrases cannot be promised, and a failed wait could click twice.

## Decision

- A wait that fails throws an `ActionDoneError`. `createMcpServer` never re-runs it, whatever its text says.
  The guard is a type check next to the phrase check, not a rule about wording.
- The text keeps the call's normal first line (`Navigated to <url>` or `Clicked: <selector>`) and says the action
  already happened, so the caller does not repeat it.
- Tests prove both routes: a selector whose browser error quotes "disconnected" (the click must be counted once),
  and a tab closed from outside while the call waits (the site must see one request). Both fail if the type check
  is taken out.

## Consequences

- Errors raised before the action keep the re-run, as before. Only the error that comes after the action is
  exempt.
- If Chrome really goes away during the wait, the caller gets an error result that says the wait failed and the
  action happened. The next call reconnects in the usual way. The failed call itself is not retried.
- Any later tool that waits after an action throws the same error type to get the same protection.
