// Who owns an agent tab, and how long it lives (Jarvis #1131), in this test
// process.
//
// The server's own functions run here, each session over an in-memory MCP
// transport, against a throwaway headless browser (test/fixtures/browser.js),
// never the Chrome on 9222. The server reaches the browser through a proxy the
// test can cut, to rebuild the connection. Its state folder is temporary. The
// time rules run with time injected into the minute check.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BROWSER, startBrowser, startSite, startProxy, waitFor, pause, removeQuietly } from "./fixtures/browser.js";

const text = (result) => result.content.map((c) => c.text ?? "").join("\n");

// The pid of a process that has run and exited.
function deadPid() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    child.once("exit", () => resolve(child.pid));
  });
}

describe("tab ownership, in the test process", { skip: BROWSER ? false : "no headless browser installed", timeout: 240000 }, () => {
  let browser, site, proxy, stateDir, settingsDir, server, watched;
  const logs = [];
  const quietError = console.error;
  const sessions = [];

  before(async () => {
    site = await startSite();
    browser = await startBrowser();
    proxy = await startProxy(browser.endpoint);
    stateDir = mkdtempSync(join(tmpdir(), "chrome-mcp-owners-state-"));
    settingsDir = mkdtempSync(join(tmpdir(), "chrome-mcp-owners-settings-"));
    // The server module reads these once, when it is imported.
    process.env.CDP_ENDPOINT = proxy.endpoint;
    process.env.CHROME_MCP_STATE_DIR = stateDir;
    for (const name of ["CHROME_MCP_TAB_IDLE_MS", "CHROME_MCP_BLANK_IDLE_MS", "CHROME_MCP_DISCONNECT_AFTER_MS"]) delete process.env[name];
    console.error = (line) => logs.push(String(line));
    server = await import("../index.js");
    server.configureTeamsBlock(join(settingsDir, "missing.json")); // off until a test writes a file that says on
    // A tab nobody opens through the server, watched to the end (criterion 27).
    watched = await browser.openUnownedTab(site.url("/plain?tag=watched"));
    await waitFor(() => site.count("site.test", "/plain", "watched") === 1, { what: "the watched tab to load" });
  }, { timeout: 90000 });

  after(async () => {
    try {
      for (const s of sessions) await s.client.close().catch(() => {});
      await server?.disconnectFromChrome("the tests are done");
    } finally {
      console.error = quietError;
      await proxy?.stop();
      await browser?.stop();
      site?.stop();
      removeQuietly(stateDir);
      removeQuietly(settingsDir);
    }
  });

  async function connect(label) {
    const session = server.newSession({ extraTeamsHosts: ["teams.test"] });
    session.label = label;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.createMcpServer(session).connect(serverSide);
    const client = new Client({ name: "tab-owners-test", version: "0" });
    await client.connect(clientSide);
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const s = {
      session, client, call,
      text: async (name, args) => text(await call(name, args)),
      owned: () => [...server.tabRegistry()].filter(([, entry]) => entry.session === session).map(([id]) => id),
    };
    sessions.push(s);
    return s;
  }

  const pageIds = async () => new Set((await browser.pages()).map((p) => p.id));
  const pageById = async (id) => (await browser.pages()).find((p) => p.id === id);
  // Playwright lists a page a moment after Chrome has it, so this asks again.
  const indexOfTab = async (s, fragment) => {
    let list;
    const line = await waitFor(async () => {
      list = await s.text("chrome_tabs", { action: "list" });
      return list.split("\n").find((l) => l.includes(fragment));
    }, { what: `a tab on ${fragment} in chrome_tabs list` });
    return Number(line.match(/\[(\d+)\]/)[1]);
  };

  test("criterion 1: two chrome_tabs new calls put both tabs in the session's set", async () => {
    const a = await connect("a");
    const before = await pageIds();
    await a.text("chrome_tabs", { action: "new", url: site.url("/plain?tag=a1") });
    await a.text("chrome_tabs", { action: "new", url: site.url("/plain?tag=a2") });
    const added = [...await pageIds()].filter((id) => !before.has(id));
    assert.equal(added.length, 2);
    assert.deepEqual(new Set(a.owned()), new Set(added));
    await server.endSession(a.session, "test");
  });

  for (const state of ["off", "on"]) {
    test(`criterion 2: a popup, and a popup of that popup, join the owner before their first request (Teams block ${state})`, async () => {
      if (state === "on") server.configureTeamsBlock(writeOnSettings(settingsDir));
      const b = await connect(`b-${state}`);
      const seen = {};
      // Runs as each request arrives at the site: how many tabs does the owner hold right then?
      site.onRequest = ({ path, tag }) => { if (tag === state && !(path in seen)) seen[path] = b.owned().length; };
      try {
        await b.text("chrome_navigate", { url: site.url(`/opener?tag=${state}`) });
        assert.equal(b.owned().length, 1);
        await b.text("chrome_click", { selector: "#blank" }); // target=_blank
        await waitFor(() => "/popup-1" in seen, { what: "the link's popup" });
        assert.equal(seen["/popup-1"], 2, "the link's popup was in the set at its first request");
        await b.text("chrome_click", { selector: "#open" }); // window.open
        await waitFor(() => "/popup-2" in seen, { what: "the window.open popup" });
        assert.equal(seen["/popup-2"], 3, "the window.open popup was in the set at its first request");
        // A popup of a popup: drive the first popup (it is the session's own) and open one from it.
        await b.text("chrome_tabs", { action: "select", index: await indexOfTab(b, `/popup-1?tag=${state}`) });
        await b.text("chrome_click", { selector: "#open" });
        await waitFor(() => "/popup-of-popup" in seen, { what: "the popup's popup" });
        assert.equal(seen["/popup-of-popup"], 4, "the popup's own popup was in the set at its first request");
      } finally {
        site.onRequest = null;
        await server.endSession(b.session, "test");
      }
      for (const path of ["/opener", "/popup-1", "/popup-2", "/popup-of-popup"]) {
        assert.equal((await browser.pages()).some((p) => p.url.includes(`${path}?tag=${state}`)), false, `${path} closed with its session`);
      }
      if (state === "on") server.configureTeamsBlock(join(settingsDir, "missing.json"));
    });
  }

  test("criteria 3 and 4: a tab the session only selected, and its popup, are in no set and outlive every rule", async () => {
    const other = await browser.openUnownedTab(site.url("/opener?tag=unowned"));
    await waitFor(async () => (await pageById(other.id))?.url.includes("/opener"), { what: "the unowned tab" });
    const c = await connect("c");
    await c.text("chrome_tabs", { action: "select", index: await indexOfTab(c, "/opener?tag=unowned") });
    await c.text("chrome_click", { selector: "#open" }); // a popup whose opener nobody owns
    const popup = await waitFor(async () => (await browser.pages()).find((p) => p.url.includes("/popup-2?tag=unowned")), { what: "the unowned tab's popup" });
    assert.deepEqual(c.owned(), []);
    assert.equal(server.tabRegistry().has(popup.id), false);
    // Every rule: the idle limits a day ahead, the cap (another session fills up), and the session's end.
    const filler = await connect("filler");
    for (let i = 0; i < 6; i++) await filler.text("chrome_tabs", { action: "new", url: site.url(`/plain?tag=filler-${i}`) });
    assert.equal(filler.owned().length, 5);
    await server.checkTabLimits(Date.now() + 24 * 3600e3);
    await server.endSession(c.session, "test");
    await server.endSession(filler.session, "test");
    assert.equal((await pageById(other.id))?.url, site.url("/opener?tag=unowned"), "the selected tab is open and unchanged");
    assert.ok(await pageById(popup.id), "its popup is open");
    assert.equal(site.count("site.test", "/opener", "unowned"), 1, "the selected tab was never reloaded");
    await browser.closeTab(popup.id);
    await browser.closeTab(other.id);
  });

  test("criteria 12 to 15: a blank tab closes at its limit with no note; a page closes at its own, with a note", async () => {
    const d = await connect("d");
    await d.text("chrome_tabs", { action: "new" }); // about:blank
    const [blankId] = d.owned();
    const url = site.url("/titled?tag=limits");
    await d.text("chrome_tabs", { action: "new", url });
    const pageId = d.owned().find((id) => id !== blankId);
    await waitFor(async () => (await pageById(pageId))?.title === "Titled limits", { what: "the page's title" });
    const t0 = Date.now();
    const { blankIdleMs, tabIdleMs } = server.LIMITS;

    await server.checkTabLimits(t0 + blankIdleMs - 5000);
    assert.deepEqual(new Set(d.owned()), new Set([blankId, pageId]), "nothing closes before the blank limit");

    await server.checkTabLimits(t0 + blankIdleMs + 1000);
    assert.equal(await pageById(blankId), undefined, "the blank tab closed");
    assert.ok(await pageById(pageId), "the page stays until its own limit");
    const listed = await d.call("chrome_tabs", { action: "list" });
    assert.doesNotMatch(text(listed), /Tab closed/, "a blank tab leaves no note");

    await server.checkTabLimits(t0 + tabIdleMs + 60000);
    assert.equal(await pageById(pageId), undefined, "the page closed");
    const snapshot = await d.call("chrome_snapshot");
    assert.deepEqual(snapshot.content, [{
      type: "text",
      text: `Tab closed after 2 hours without a call. It was on ${url} (Titled limits). To go back, call chrome_navigate with that URL.`,
    }], "the call did not run and returned only the note");
    assert.equal(await d.text("chrome_page_info"), server.NO_TAB, "the note is delivered once");

    const before = await pageIds();
    assert.match(await d.text("chrome_navigate", { url }), /^Navigated to .*\/titled\?tag=limits\nTitle: Titled limits/);
    const added = [...await pageIds()].filter((id) => !before.has(id));
    assert.equal(added.length, 1);
    assert.deepEqual(d.owned(), added, "the new tab is the session's own");
    await server.endSession(d.session, "test");
  });

  test("criterion 17: a sixth tab, by chrome_tabs new or as a popup, closes the least recently used tab that is not current", async () => {
    const e = await connect("e");
    const ids = [];
    for (let i = 1; i <= 5; i++) {
      const before = await pageIds();
      await e.text("chrome_tabs", { action: "new", url: site.url(`/opener?tag=cap-${i}`) });
      ids.push([...await pageIds()].find((id) => !before.has(id)));
    }
    // Use tab 1 again, then 5: the least recently used is now tab 2, not tab 1.
    await e.text("chrome_tabs", { action: "select", index: await indexOfTab(e, "tag=cap-1") });
    await e.text("chrome_tabs", { action: "select", index: await indexOfTab(e, "tag=cap-5") });

    const sixth = await e.text("chrome_tabs", { action: "new", url: site.url("/opener?tag=cap-6") });
    assert.match(sixth, new RegExp(`^Tab closed because this session holds at most 5 tabs\\. It was on ${site.url("/opener?tag=cap-2").replace(/[.?]/g, "\\$&")} \\(opener cap-2\\)\\.`));
    assert.match(sixth, /\nOpened new tab: .*cap-6/);
    assert.equal(await pageById(ids[1]), undefined, "tab 2 closed");
    assert.equal(e.owned().length, 5);

    // A popup as the sixth: from the current tab (6). Tab 3 is now the least recently used.
    const clicked = await e.text("chrome_click", { selector: "#blank" });
    await waitFor(async () => (await browser.pages()).some((p) => p.url.includes("/popup-1?tag=cap-6")), { what: "the popup" });
    await waitFor(async () => !(await pageById(ids[2])), { what: "tab 3 to close" });
    const next = await e.text("chrome_tabs", { action: "list" });
    const noted = [clicked, next].find((t) => t.startsWith("Tab closed because"));
    assert.ok(noted, `a result after the popup names the closed tab:\n${clicked}\n---\n${next}`);
    assert.match(noted, /It was on .*\/opener\?tag=cap-3 \(opener cap-3\)/);
    assert.equal(e.owned().length, 5);
    for (const id of [ids[0], ids[3], ids[4]]) assert.ok(e.owned().includes(id), "the other tabs stay");
    await server.endSession(e.session, "test");
  });

  test("criteria 20 and 21: the minute check closes a dead server's listed tabs; a live server's file and another endpoint's are untouched", async () => {
    const dead = await browser.openUnownedTab(site.url("/plain?tag=dead-listed"));
    const otherEndpoint = await browser.openUnownedTab(site.url("/plain?tag=other-endpoint"));
    const liveListed = await browser.openUnownedTab(site.url("/plain?tag=live-listed"));
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      const [deadA, deadB] = [await deadPid(), await deadPid()];
      const write = (pid, cdpEndpoint, targets) => {
        const path = join(stateDir, `owned-${pid}.json`);
        writeFileSync(path, JSON.stringify({ pid, cdpEndpoint, targets }));
        return path;
      };
      const deadFile = write(deadA, proxy.endpoint, [dead.id, "0000000000000000000000000000NONE"]);
      const otherFile = write(deadB, "http://127.0.0.1:1", [otherEndpoint.id]);
      const liveFile = write(live.pid, proxy.endpoint, [liveListed.id]);
      const [otherText, liveText] = [readFileSync(otherFile, "utf8"), readFileSync(liveFile, "utf8")];

      await server.runMinuteCheck();

      assert.equal(await pageById(dead.id), undefined, "the dead server's tab closed");
      assert.equal(existsSync(deadFile), false, "its file is gone");
      assert.ok(await pageById(otherEndpoint.id), "another endpoint's tab is open");
      assert.equal(readFileSync(otherFile, "utf8"), otherText);
      assert.ok(await pageById(liveListed.id), "a live server's tab is open");
      assert.equal(readFileSync(liveFile, "utf8"), liveText);
      assert.ok(logs.some((l) => new RegExp(`closed tab ${dead.id.slice(0, 8)} on site\\.test:\\d+ \\(server ${deadA} ended\\)$`).test(l)), logs.join("\n"));
    } finally {
      live.kill();
      await browser.closeTab(otherEndpoint.id);
      await browser.closeTab(liveListed.id);
    }
  });

  test("criteria 24 and 25: after the connection is rebuilt, the tabs stay the session's, the current one is found by id, and the guard protects every one (Teams block on)", async () => {
    server.configureTeamsBlock(writeOnSettings(settingsDir));
    const f = await connect("f");
    // Tab 1 goes to the stand-in Teams host on its own, 4 seconds after it loads.
    await f.text("chrome_tabs", { action: "new", url: site.url("/teams-later?ms=4000&tag=after-reconnect") });
    await f.text("chrome_tabs", { action: "new", url: site.url("/plain?tag=f-current") });
    const owned = new Set(f.owned());
    const current = f.session.currentTargetId;
    const pagesBefore = await pageIds();
    assert.equal(owned.size, 2);

    proxy.dropAll(); // Playwright's socket and the guard's both go
    await waitFor(() => logs.some((l) => l.includes("disconnected from Chrome (the connection was lost)")), { what: "the lost connection" });
    const connectsBefore = logs.filter((l) => l.includes("connected to Chrome (CDP")).length;

    assert.match(await f.text("chrome_page_info"), /URL: .*tag=f-current/, "the call reconnected and found the current tab");
    assert.equal(logs.filter((l) => l.includes("connected to Chrome (CDP")).length, connectsBefore + 1);
    assert.equal(f.session.currentTargetId, current);
    assert.deepEqual(new Set(f.owned()), owned);
    assert.deepEqual(await pageIds(), pagesBefore, "no tab opened");

    await pause(5000);
    assert.equal(site.count("teams.test", "/after-reconnect"), 0, "the tab that is not current was guarded after the reconnect");
    // The new guard is what failed it: the session's next result says so.
    assert.match(await f.text("chrome_tabs", { action: "list" }), /BLOCKED: http:\/\/teams\.test:\d+\/after-reconnect is Microsoft Teams/);
    // Control: the same page in a tab nobody owns does reach the stand-in host.
    const control = await browser.openUnownedTab(site.url("/teams-later?tag=control"));
    await waitFor(() => site.count("teams.test", "/control") === 1, { what: "the control tab to reach the stand-in" });
    await browser.closeTab(control.id);
    await server.endSession(f.session, "test");
    server.configureTeamsBlock(join(settingsDir, "missing.json"));
  });

  test("criterion 27: the tab nobody opened through the server was never closed, moved or reloaded", async () => {
    assert.equal((await pageById(watched.id))?.url, site.url("/plain?tag=watched"));
    assert.equal(site.count("site.test", "/plain", "watched"), 1);
  });

  test("criterion 18: the last page in Chrome goes to about:blank and is released, not closed", async () => {
    const g = await connect("g");
    await g.text("chrome_tabs", { action: "new", url: site.url("/plain?tag=last") });
    const [own] = g.owned();
    for (const page of await browser.pages()) if (page.id !== own) await browser.closeTab(page.id);
    await waitFor(async () => (await browser.pages()).length === 1, { what: "one page left" });

    await server.endSession(g.session, "test");

    const pages = await browser.pages();
    assert.equal(pages.length, 1, "Chrome still has a page");
    assert.equal(pages[0].id, own);
    assert.equal(pages[0].url, "about:blank");
    assert.equal(server.tabRegistry().has(own), false, "released");
    assert.ok(logs.some((l) => l.includes(`left tab ${own.slice(0, 8)} open on about:blank, the last page in Chrome`)), logs.join("\n"));
  });

  test("criterion 26: no log line holds a path or a query", () => {
    const lines = logs.filter((l) => l.startsWith("chrome-mcp: "));
    assert.ok(lines.length > 0);
    for (const line of lines) assert.doesNotMatch(line, /tag=|\/plain|\/opener|\/titled|\/popup/, line);
  });
});

function writeOnSettings(dir) {
  const path = join(dir, "on.json");
  writeFileSync(path, JSON.stringify({ teams_block: "on" }));
  return path;
}
