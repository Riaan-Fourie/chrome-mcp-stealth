// SPIKE (Jarvis #1132): the guard for the own-tabs patch to playwright-core.
// The static half fails when an upgrade or a reinstall drops the patch. The
// browser half fails when the patch is present but no longer works: a tab
// this connection did not open must show no client attached. It runs against
// a throwaway headless browser, never the Chrome on 9222.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { BROWSER, pause, startBrowser, startSite, waitFor } from "./fixtures/browser.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const lib = (...parts) => readFileSync(join(ROOT, "node_modules", "playwright-core", ...parts), "utf8");

describe("the installed playwright-core carries the own-tabs patch", () => {
  test("is the pinned version", () => {
    assert.equal(JSON.parse(lib("package.json")).version, "1.58.2");
  });
  test("crBrowser.js asks the host before it attaches, on a marked connection only", () => {
    const source = lib("lib", "server", "chromium", "crBrowser.js");
    assert.match(source, /if \(this\.options\.ownTabsOnly && !event\.admitted\) \{/);
    assert.match(source, /globalThis\[Symbol\.for\("chrome-mcp\.admitTarget"\)\]/);
  });
  test("chromium.js marks a connection that sends the own-tabs header", () => {
    assert.match(lib("lib", "server", "chromium", "chromium.js"), /ownTabsOnly: Object\.keys\(headersMap\)\.some\(\(name\) => name\.toLowerCase\(\) === "x-chrome-mcp-own-tabs"\)/);
  });
});

describe("the own-tabs patch, against a throwaway headless browser", { skip: BROWSER ? false : "no headless browser installed", timeout: 60000 }, () => {
  let browser, site, raw;
  before(async () => {
    site = await startSite();
    browser = await startBrowser();
    const { webSocketDebuggerUrl } = await (await fetch(`${browser.endpoint}/json/version`)).json();
    raw = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve) => { raw.onopen = resolve; });
  });
  after(async () => {
    raw?.close();
    delete globalThis[Symbol.for("chrome-mcp.admitTarget")];
    await browser?.stop();
    site?.stop();
  });
  const attachedById = () => new Promise((resolve) => {
    raw.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id === 1) resolve(new Map(m.result.targetInfos.map((t) => [t.targetId, t.attached]))); };
    raw.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
  });

  test("a marked connection leaves a tab it did not open unattached, and that tab keeps running", async () => {
    const foreign = await browser.openUnownedTab(site.url("/plain?tag=foreign"));
    await waitFor(async () => (await browser.pages()).find((p) => p.id === foreign.id)?.url.includes("tag=foreign"), { what: "the foreign tab" });
    globalThis[Symbol.for("chrome-mcp.admitTarget")] = () => false;
    const marked = await chromium.connectOverCDP(browser.endpoint, { headers: { "x-chrome-mcp-own-tabs": "1" } });
    try {
      assert.equal(marked.contexts()[0].pages().length, 0, "the marked connection has no page");
      // Refused targets are let go one round trip after the attach, as Puppeteer's filter does.
      const t0 = Date.now();
      await waitFor(async () => (await attachedById()).get(foreign.id) === false, { timeout: 2000, interval: 10, what: "Chrome to report no client on the foreign tab" });
      console.log(`foreign tab let go ${Date.now() - t0} ms after connectOverCDP returned`);
      await pause(500);
      assert.equal((await attachedById()).get(foreign.id), false, "and it stays unattached");
      const title = await waitFor(async () => (await browser.pages()).find((p) => p.id === foreign.id)?.title, { what: "the foreign tab's title" });
      assert.ok(title, "the foreign tab still answers");
    } finally { await marked.close(); }
  });

  test("the control: an unmarked connection attaches to the same tab", async () => {
    const [foreign] = (await browser.pages()).filter((p) => p.url.includes("tag=foreign"));
    const unmarked = await chromium.connectOverCDP(browser.endpoint);
    try {
      assert.equal((await attachedById()).get(foreign.id), true);
    } finally { await unmarked.close(); }
  });
});
