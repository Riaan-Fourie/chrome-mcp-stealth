// Navigate and click wait inside the call (Jarvis #1382), in the test process.
//
// The server's own functions run here, each session over an in-memory MCP
// transport, against a throwaway headless browser (test/fixtures/browser.js),
// never the Chrome on the agent port. The pages come from a small local site in
// this file, on a .test name the browser resolves to 127.0.0.1. Each page
// records, in the page, when it made its element visible (`window.__shownAt`),
// and the test reads that and the page's own state through the session's page,
// never through the tool under test.
//
// Times are measured by the test, from before the call to after it.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BROWSER, startBrowser, pause, removeQuietly } from "./fixtures/browser.js";

const text = (result) => result.content.map((c) => c.text ?? "").join("\n");
const lines = (result) => text(result).split("\n");

// The pages. `ms` is how long after the script runs the element shows. A page
// that shows an element records the moment, in the page, as window.__shownAt.
const SHOW = (id, ms, extra = "") => `setTimeout(() => {
    const el = document.getElementById(${JSON.stringify(id)}) || document.body.appendChild(Object.assign(document.createElement("div"), { id: ${JSON.stringify(id)}, textContent: "shown" }));
    el.style.display = "block";
    ${extra}
    window.__shownAt = Date.now();
  }, ${ms});`;

function startSite() {
  const hits = [];
  const server = createServer((req, res) => {
    const host = String(req.headers.host || "").split(":")[0];
    const url = new URL(req.url, `http://${host}`);
    const q = url.searchParams;
    const ms = Number(q.get("ms")) || 1500;
    const tag = q.get("tag") ?? "";
    hits.push({ path: url.pathname, tag });
    const html = (title, body = "", script = "") => {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end(`<!doctype html><title>${title}</title><body>${body}<script>${script}</script></body>`);
    };
    switch (url.pathname) {
      // A late element: a script inserts it ms after load. `retitle` changes the
      // title in the same step. `beacon` tells the site the script has started.
      case "/late": return html("before", "late page", `
        ${q.has("beacon") ? 'fetch("/beacon?tag=" + encodeURIComponent(' + JSON.stringify(tag) + '));' : ""}
        ${SHOW("late", ms, q.has("retitle") ? 'document.title = "after";' : "")}`);
      case "/beacon": return html("beacon");
      // Hidden then shown: the element is in the page from the start with display: none.
      case "/hidden": return html("hidden", '<div id="panel" style="display:none">panel</div>', SHOW("panel", ms));
      // The element is in the markup.
      case "/ready": return html("ready", '<div id="ready">here</div>');
      // A button that shows a panel ms after a click, and counts its clicks.
      case "/reveal": return html("reveal", '<button id="reveal">reveal</button><div id="panel" style="display:none">panel</div>',
        `window.__clicks = 0; document.getElementById("reveal").onclick = () => { window.__clicks++; ${SHOW("panel", ms)} };`);
      case "/link": return html("link", `<a id="go" href="/slow?ms=${ms}">go</a>`);
      // The page a link leads to: its element appears ms after its load.
      case "/slow": return html("slow", "slow page", SHOW("slow", ms));
      // A button that counts its clicks, and nothing to wait for.
      case "/plain": return html("plain", '<button id="count">count</button>', 'window.__clicks = 0; document.getElementById("count").onclick = () => { window.__clicks++; };');
      case "/second": return html("second", "second page");
      default: res.writeHead(404); return res.end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    resolve({
      url: (path) => `http://site.test:${port}${path}`,
      count: (path, tag) => hits.filter((h) => h.path === path && (tag === undefined || h.tag === tag)).length,
      stop: () => { server.closeAllConnections(); server.close(); },
    });
  }));
}

describe("navigate and click wait inside the call", { skip: BROWSER ? false : "no headless browser installed", timeout: 240000 }, () => {
  let browser, site, stateDir, server;
  const logs = [];
  const quietError = console.error;
  const sessions = [];

  before(async () => {
    site = await startSite();
    browser = await startBrowser();
    stateDir = mkdtempSync(join(tmpdir(), "chrome-mcp-wait-state-"));
    // The server module reads these once, when it is imported.
    process.env.CDP_ENDPOINT = browser.endpoint;
    process.env.CHROME_MCP_STATE_DIR = stateDir;
    for (const name of ["CHROME_MCP_TAB_IDLE_MS", "CHROME_MCP_BLANK_IDLE_MS", "CHROME_MCP_DISCONNECT_AFTER_MS"]) delete process.env[name];
    console.error = (line) => logs.push(String(line));
    server = await import("../index.js");
    server.configureTeamsBlock(join(stateDir, "missing.json")); // the Teams block is off
  }, { timeout: 90000 });

  after(async () => {
    try {
      for (const s of sessions) await s.client.close().catch(() => {});
      await server?.disconnectFromChrome("the tests are done");
    } finally {
      console.error = quietError;
      await browser?.stop();
      site?.stop();
      removeQuietly(stateDir);
    }
  });

  async function connect(label) {
    const session = server.newSession();
    session.label = label;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.createMcpServer(session).connect(serverSide);
    const client = new Client({ name: "wait-in-call-test", version: "0" });
    await client.connect(clientSide);
    const s = { session, client };
    s.call = (name, args = {}) => client.callTool({ name, arguments: args });
    // One call, timed by the test: the start, the end and how long it took.
    s.timed = async (name, args = {}) => {
      const start = Date.now();
      const result = await s.call(name, args);
      const end = Date.now();
      return { result, start, end, took: end - start };
    };
    // What the page itself says, read through the session's page.
    s.page = (fn, arg) => s.session.page.evaluate(fn, arg);
    s.visible = (selector) => s.page((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
    }, selector);
    s.clicks = () => s.page(() => window.__clicks);
    s.shownAt = () => s.page(() => window.__shownAt ?? null);
    s.location = () => s.page(() => location.href);
    sessions.push(s);
    return s;
  }

  // A session that is ended, and its tab closed, whatever the test does.
  async function withSession(label, fn) {
    const s = await connect(label);
    try { return await fn(s); } finally { await server.endSession(s.session, "test"); }
  }

  const ok = (result, what) => assert.ok(!result.isError, `${what} returned an error: ${text(result)}`);

  // ---------------------------------------------------------------- Pass 1

  test("criterion 1: navigate with waitFor returns once the late element is visible, with a Found line; without it the element is still missing", async () => {
    await withSession("c1", async (s) => {
      const control = await s.call("chrome_navigate", { url: site.url("/late?ms=1500") });
      ok(control, "the control navigate");
      assert.equal(await s.visible("#late"), false, "the control navigate (no waitFor) returned while the element was still missing");
      assert.equal(lines(control).some((l) => l.startsWith("Found:")), false, "the control has no Found line");

      const url = site.url("/late?ms=1500");
      const { result } = await s.timed("chrome_navigate", { url, waitFor: "#late" });
      ok(result, "navigate with waitFor");
      assert.equal(await s.visible("#late"), true, "the element is visible right after the call returns");
      assert.deepEqual(lines(result), [`Navigated to ${url}`, "Title: before", "Mode: fast", "Found: #late"]);
    });
  });

  test("criterion 2: navigate with waitFor returns once a hidden element is shown, not once it is in the page", async () => {
    await withSession("c2", async (s) => {
      const { result } = await s.timed("chrome_navigate", { url: site.url("/hidden?ms=1500"), waitFor: "#panel" });
      ok(result, "navigate with waitFor");
      assert.notEqual(await s.page(() => getComputedStyle(document.getElementById("panel")).display), "none", "the panel's display is no longer none");
      assert.equal(await s.visible("#panel"), true);
    });
  });

  test("criterion 3: the Title line is read after the wait, and shows the title the page set", async () => {
    await withSession("c3", async (s) => {
      const { result } = await s.timed("chrome_navigate", { url: site.url("/late?ms=1500&retitle=1"), waitFor: "#late" });
      ok(result, "navigate with waitFor");
      assert.ok(lines(result).includes("Title: after"), `the Title line shows the new title: ${text(result)}`);
    });
  });

  test("criterion 4: an element that is visible at load adds no fixed delay", async () => {
    await withSession("c4", async (s) => {
      await s.call("chrome_navigate", { url: site.url("/plain") }); // opens the tab, so it is not in the timing
      const plain = await s.timed("chrome_navigate", { url: site.url("/ready") });
      const waited = await s.timed("chrome_navigate", { url: site.url("/ready"), waitFor: "#ready" });
      ok(waited.result, "navigate with waitFor");
      assert.ok(lines(waited.result).includes("Found: #ready"));
      assert.ok(waited.took - plain.took <= 1000, `with waitFor ${waited.took} ms, plain ${plain.took} ms: at most 1000 ms longer`);
    });
  });

  // ---------------------------------------------------------------- Pass 2

  test("criterion 5: click with waitFor returns once the panel is visible, after one click, with the Found line", async () => {
    await withSession("c5", async (s) => {
      const url = site.url("/reveal?ms=1000");
      await s.call("chrome_navigate", { url });
      const { result } = await s.timed("chrome_click", { selector: "#reveal", waitFor: "#panel" });
      ok(result, "click with waitFor");
      assert.equal(await s.visible("#panel"), true, "the panel is visible right after the call returns");
      assert.equal(await s.clicks(), 1, "the click happened exactly once");
      assert.deepEqual(lines(result), ["Clicked: #reveal", `URL: ${url}`, "Mode: fast", "Found: #panel"]);
    });
  });

  test("criterion 6: a click that loads a page waits on the new page", async () => {
    await withSession("c6", async (s) => {
      await s.call("chrome_navigate", { url: site.url("/link?ms=1200") });
      const { result } = await s.timed("chrome_click", { selector: "#go", waitFor: "#slow" });
      ok(result, "click with waitFor on the new page");
      assert.equal(await s.visible("#slow"), true, "the element of the new page is visible right after the call returns");
      assert.ok(lines(result).includes(`URL: ${site.url("/slow?ms=1200")}`), `the URL line shows the new page: ${text(result)}`);
      assert.ok(lines(result).includes("Found: #slow"));
    });
  });

  test("criterion 7: in stealth mode both tools return only once the element is visible", async () => {
    // Stealth mode adds its own delays after the action. The pages show their
    // element after those delays can have ended, so a call that ignored waitFor
    // would return before it: a navigate sleeps at most 4 s, a click about 1.5 s.
    await Promise.all([
      withSession("c7-navigate", async (s) => {
        ok(await s.call("chrome_set_mode", { mode: "stealth" }), "set stealth");
        const { result } = await s.timed("chrome_navigate", { url: site.url("/late?ms=5500"), waitFor: "#late" });
        ok(result, "stealth navigate with waitFor");
        assert.equal(await s.visible("#late"), true, "stealth navigate: the element is visible right after the call returns");
        assert.ok(lines(result).includes("Mode: stealth") && lines(result).includes("Found: #late"), text(result));
      }),
      withSession("c7-click", async (s) => {
        ok(await s.call("chrome_set_mode", { mode: "stealth" }), "set stealth");
        await s.call("chrome_navigate", { url: site.url("/reveal?ms=3000") });
        const { result } = await s.timed("chrome_click", { selector: "#reveal", waitFor: "#panel" });
        ok(result, "stealth click with waitFor");
        assert.equal(await s.visible("#panel"), true, "stealth click: the panel is visible right after the call returns");
        assert.equal(await s.clicks(), 1);
        assert.ok(lines(result).includes("Mode: stealth") && lines(result).includes("Found: #panel"), text(result));
      }),
    ]);
  });

  // ---------------------------------------------------------------- Pass 3

  test("criterion 8: settleMs with no waitFor pauses, for navigate and for click", async () => {
    await withSession("c8", async (s) => {
      await s.call("chrome_navigate", { url: site.url("/plain") }); // opens the tab
      const navControl = await s.timed("chrome_navigate", { url: site.url("/plain") });
      assert.ok(navControl.took < 1000, `the control navigate took ${navControl.took} ms, under 1000`);
      const nav = await s.timed("chrome_navigate", { url: site.url("/plain"), settleMs: 1500 });
      ok(nav.result, "navigate with settleMs");
      assert.ok(nav.took >= 1450, `navigate with settleMs 1500 took ${nav.took} ms`);

      await s.call("chrome_navigate", { url: site.url("/reveal?ms=1000") });
      const clickControl = await s.timed("chrome_click", { selector: "#reveal" });
      assert.ok(clickControl.took < 1000, `the control click took ${clickControl.took} ms, under 1000`);
      const click = await s.timed("chrome_click", { selector: "#reveal", settleMs: 1500 });
      ok(click.result, "click with settleMs");
      assert.ok(click.took >= 1450, `click with settleMs 1500 took ${click.took} ms`);
    });
  });

  test("criterion 9: with waitFor and settleMs, the pause starts once the element is visible", async () => {
    await withSession("c9", async (s) => {
      const nav = await s.timed("chrome_navigate", { url: site.url("/late?ms=1000"), waitFor: "#late", settleMs: 800 });
      ok(nav.result, "navigate with both");
      const navShown = await s.shownAt();
      assert.equal(typeof navShown, "number", "the page recorded when it showed the element");
      assert.ok(nav.end - navShown >= 750, `navigate returned ${nav.end - navShown} ms after the element was shown, at least 750`);

      await s.call("chrome_navigate", { url: site.url("/reveal?ms=1000") });
      const click = await s.timed("chrome_click", { selector: "#reveal", waitFor: "#panel", settleMs: 800 });
      ok(click.result, "click with both");
      const clickShown = await s.shownAt();
      assert.equal(typeof clickShown, "number", "the page recorded when it showed the panel");
      assert.ok(click.end - clickShown >= 750, `click returned ${click.end - clickShown} ms after the panel was shown, at least 750`);
    });
  });

  test("criterion 10: a settleMs above 10000 pauses 10000 ms and no more, and says so; the schema declares the maximum", async () => {
    const tools = (await (await connect("c10-list")).client.listTools()).tools;
    for (const name of ["chrome_navigate", "chrome_click"]) {
      assert.equal(tools.find((t) => t.name === name).inputSchema.properties.settleMs?.maximum, 10000, `${name}: settleMs maximum`);
    }
    // Each call takes about 10 seconds, so both run at once, in two sessions.
    await Promise.all([
      withSession("c10-navigate", async (s) => {
        await s.call("chrome_navigate", { url: site.url("/plain") });
        const { result, took } = await s.timed("chrome_navigate", { url: site.url("/plain"), settleMs: 60000 });
        ok(result, "navigate with settleMs 60000");
        assert.ok(took >= 9900 && took <= 13000, `navigate with settleMs 60000 took ${took} ms`);
        assert.ok(text(result).includes("settleMs") && text(result).includes("10000"), text(result));
      }),
      withSession("c10-click", async (s) => {
        await s.call("chrome_navigate", { url: site.url("/plain") });
        const { result, took } = await s.timed("chrome_click", { selector: "#count", settleMs: 60000 });
        ok(result, "click with settleMs 60000");
        assert.ok(took >= 9900 && took <= 13000, `click with settleMs 60000 took ${took} ms`);
        assert.ok(text(result).includes("settleMs") && text(result).includes("10000"), text(result));
      }),
    ]);
  });

  // ---------------------------------------------------------------- Pass 4

  test("criterion 11: a waitFor that never shows is an error after about 5000 ms, that names the selector and keeps the first line; settleMs is not paid", async () => {
    // Each call takes about 5 seconds, so both run at once, in two sessions.
    const url = site.url("/plain");
    await Promise.all([
      withSession("c11-navigate", async (s) => {
        await s.call("chrome_navigate", { url: site.url("/second") }); // opens the tab
        const { result, took } = await s.timed("chrome_navigate", { url, waitFor: "#never", settleMs: 3000 });
        assert.ok(took >= 4900 && took <= 8000, `navigate took ${took} ms: about 5000, with no settleMs after it`);
        assert.equal(result.isError, true, "an error result");
        for (const part of [`Navigated to ${url}`, "#never", "5000", "timed out"]) assert.ok(text(result).includes(part), `the text has "${part}": ${text(result)}`);
      }),
      withSession("c11-click", async (s) => {
        await s.call("chrome_navigate", { url });
        const { result, took } = await s.timed("chrome_click", { selector: "#count", waitFor: "#never", settleMs: 3000 });
        assert.ok(took >= 4900 && took <= 8000, `click took ${took} ms: about 5000, with no settleMs after it`);
        assert.equal(result.isError, true, "an error result");
        for (const part of ["Clicked: #count", "#never", "5000", "timed out"]) assert.ok(text(result).includes(part), `the text has "${part}": ${text(result)}`);
        assert.equal(await s.clicks(), 1, "the click happened, once");
      }),
    ]);
  });

  test("criterion 12: a waitFor that is not a valid selector is an error at once, that names waitFor and the selector and keeps the first line", async () => {
    await withSession("c12", async (s) => {
      const url = site.url("/plain");
      await s.call("chrome_navigate", { url });
      const nav = await s.timed("chrome_navigate", { url, waitFor: "##((" });
      assert.ok(nav.took <= 2000, `navigate took ${nav.took} ms`);
      assert.equal(nav.result.isError, true);
      for (const part of [`Navigated to ${url}`, "waitFor", "##(("]) assert.ok(text(nav.result).includes(part), `the text has "${part}": ${text(nav.result)}`);
      const click = await s.timed("chrome_click", { selector: "#count", waitFor: "##((" });
      assert.ok(click.took <= 2000, `click took ${click.took} ms`);
      assert.equal(click.result.isError, true);
      for (const part of ["Clicked: #count", "waitFor", "##(("]) assert.ok(text(click.result).includes(part), `the text has "${part}": ${text(click.result)}`);
      assert.equal(await s.clicks(), 1, "the click happened, once");
    });
  });

  test("criterion 13: an argument of the wrong kind is refused, names the argument, and the action does not happen", async () => {
    const bad = [["waitFor", ""], ["waitFor", "   "], ["waitFor", 5], ["waitFor", true], ["waitFor", null],
      ["settleMs", -1], ["settleMs", "100"], ["settleMs", true], ["settleMs", null]];
    await withSession("c13", async (s) => {
      const plainUrl = site.url("/plain");
      await s.call("chrome_navigate", { url: plainUrl });
      for (const [name, value] of bad) {
        const result = await s.call("chrome_navigate", { url: site.url("/second?tag=c13"), [name]: value });
        assert.equal(result.isError, true, `navigate with ${name} ${JSON.stringify(value)} is an error`);
        assert.ok(text(result).includes(`"${name}"`), `the error names ${name}: ${text(result)}`);
      }
      assert.equal(await s.location(), plainUrl, "no navigation happened");
      assert.equal(site.count("/second", "c13"), 0, "the site never saw a request for the second page");

      await s.call("chrome_navigate", { url: site.url("/reveal?ms=1000") });
      for (const [name, value] of bad) {
        const result = await s.call("chrome_click", { selector: "#reveal", [name]: value });
        assert.equal(result.isError, true, `click with ${name} ${JSON.stringify(value)} is an error`);
        assert.ok(text(result).includes(`"${name}"`), `the error names ${name}: ${text(result)}`);
      }
      assert.equal(await s.clicks(), 0, "no click happened");
    });
  });

  test("criterion 14: a blocked domain and a click with no tab give the same refusal at once, with or without the new arguments", async () => {
    const blocked = "http://169.254.169.254/latest/meta-data/";
    const extra = { waitFor: "#never", settleMs: 3000 };
    await withSession("c14-blocked", async (s) => {
      const without = await s.timed("chrome_navigate", { url: blocked });
      const withArgs = await s.timed("chrome_navigate", { url: blocked, ...extra });
      assert.ok(text(without.result).startsWith("BLOCKED:"), text(without.result));
      assert.equal(text(withArgs.result), text(without.result));
      assert.ok(withArgs.took <= 2000, `the refusal took ${withArgs.took} ms`);
    });
    await withSession("c14-no-tab", async (s) => {
      const without = await s.timed("chrome_click", { selector: "#count" });
      const withArgs = await s.timed("chrome_click", { selector: "#count", ...extra });
      assert.equal(text(without.result), server.NO_TAB);
      assert.equal(text(withArgs.result), text(without.result));
      assert.ok(withArgs.took <= 2000, `the refusal took ${withArgs.took} ms`);
    });
  });

  // The error is raised after the action ran. An error that mentions a lost
  // connection used to make createMcpServer re-run the whole call, which would
  // click or navigate a second time.
  test("a failed wait whose text holds a phrase that makes a call re-run is not re-run", async () => {
    await withSession("rerun-text", async (s) => {
      // The browser's own message for this selector quotes it, so it holds "disconnected".
      await s.call("chrome_navigate", { url: site.url("/plain") });
      const result = await s.call("chrome_click", { selector: "#count", waitFor: "##((disconnected" });
      assert.equal(result.isError, true);
      assert.ok(text(result).includes("disconnected") && text(result).includes("Clicked: #count"), text(result));
      assert.equal(await s.clicks(), 1, "the click happened once, not again after a reconnect");
    });
  });

  test("a wait that fails because its tab was closed is not re-run", async () => {
    await withSession("rerun-closed", async (s) => {
      // The tab is closed from outside while the call waits: Playwright says the page "has been closed".
      const tag = "rerun-closed";
      const pending = s.timed("chrome_navigate", { url: site.url(`/late?ms=60000&beacon=1&tag=${tag}`), waitFor: "#late" });
      for (let waited = 0; site.count("/beacon", tag) === 0; waited += 100) {
        assert.ok(waited < 10000, "the page started");
        await pause(100);
      }
      await pause(1500); // the page has loaded and the call is in its wait, even on a slow machine
      const tab = (await browser.pages()).find((p) => p.url.includes(`tag=${tag}`));
      assert.ok(tab, "the page is open in the browser");
      await browser.closeTab(tab.id);
      const { result, took } = await pending;
      assert.equal(result.isError, true);
      assert.ok(took < 5000, `the call failed when the tab closed (${took} ms), it did not wait out its limit`);
      assert.ok(text(result).includes("Navigated to") && text(result).includes("waitFor"), text(result));
      assert.equal(site.count("/late", tag), 1, "the page was requested once: the call was not run again");
    });
  });

  // ---------------------------------------------------------------- Pass 5

  test("criterion 15: with neither argument, or settleMs 0, the result is the text of today and adds no delay", async () => {
    await withSession("c15", async (s) => {
      const url = site.url("/plain");
      await s.call("chrome_navigate", { url }); // opens the tab
      const navText = ["Navigated to " + url, "Title: plain", "Mode: fast"].join("\n");
      const clickText = ["Clicked: #count", `URL: ${url}`, "Mode: fast"].join("\n");
      for (const args of [{}, { settleMs: 0 }]) {
        const nav = await s.timed("chrome_navigate", { url, ...args });
        assert.equal(text(nav.result), navText, `navigate ${JSON.stringify(args)}`);
        assert.ok(nav.took < 1000, `navigate ${JSON.stringify(args)} took ${nav.took} ms`);
        const click = await s.timed("chrome_click", { selector: "#count", ...args });
        assert.equal(text(click.result), clickText, `click ${JSON.stringify(args)}`);
        assert.ok(click.took < 1000, `click ${JSON.stringify(args)} took ${click.took} ms`);
      }
    });
  });

  test("criterion 16: chrome_wait still waits for a selector, times out on one that never shows, and waits a time with no tab", async () => {
    await withSession("c16", async (s) => {
      await s.call("chrome_navigate", { url: site.url("/ready") });
      assert.equal(text(await s.call("chrome_wait", { selector: "#ready" })), "Found: #ready");
      const missing = await s.timed("chrome_wait", { selector: "#never", timeout: 300 });
      assert.equal(missing.result.isError, true);
      assert.ok(/Timeout 300ms exceeded/.test(text(missing.result)), text(missing.result));
      assert.ok(missing.took >= 250 && missing.took < 3000, `the missing selector took ${missing.took} ms`);
    });
    await withSession("c16-no-tab", async (s) => {
      assert.equal(text(await s.call("chrome_wait", { timeout: 200 })), "Waited 200ms");
    });
  });

  test("criterion 17: tools/list shows waitFor and settleMs on navigate and click, optional, and the old arguments unchanged", async () => {
    const { tools } = await (await connect("c17")).client.listTools();
    const old = {
      chrome_navigate: { required: ["url"], properties: { url: { type: "string", description: "URL to navigate to" } } },
      chrome_click: { required: ["selector"], properties: { selector: { type: "string", description: "CSS/Playwright selector" } } },
    };
    for (const name of ["chrome_navigate", "chrome_click"]) {
      const tool = tools.find((t) => t.name === name);
      const { properties, required } = tool.inputSchema;
      assert.equal(properties.waitFor.type, "string", `${name}: waitFor is a string`);
      assert.equal(properties.settleMs.type, "number", `${name}: settleMs is a number`);
      assert.equal(properties.settleMs.minimum, 0, `${name}: settleMs minimum`);
      assert.equal(properties.settleMs.maximum, 10000, `${name}: settleMs maximum`);
      assert.deepEqual(required, old[name].required, `${name}: only the old argument is required`);
      for (const [key, schema] of Object.entries(old[name].properties)) assert.deepEqual(properties[key], schema, `${name}: ${key} is unchanged`);
      assert.ok(tool.description.includes("waitFor") && tool.description.includes("settleMs"), `${name}: the description names both`);
      assert.ok(properties.waitFor.description.includes("5000"), `${name}: waitFor says its limit`);
      assert.ok(properties.settleMs.description.includes("10000"), `${name}: settleMs says its cap`);
    }
  });
});
