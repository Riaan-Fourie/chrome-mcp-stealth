// Agents never open Microsoft Teams in the agent Chrome (Jarvis #1125).
//
// The browser cases run against a throwaway headless browser that this file
// starts and stops, never the Chrome on 9222. That browser resolves only the
// test hosts below, to a local server, and nothing else: no request can reach
// the internet, so no case can open a real Teams page. "teams.test" stands in
// for Teams through the test-only fixture in test/fixtures/teams-server.js.
// The cases skip when no headless browser is installed (as in CI).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium } from "playwright-core";
import { isTeamsUrl, teamsRefusal, withTeamsBlocks, newSession, TEAMS_HOSTS, TEAMS_SCHEMES } from "../index.js";

const ENTRY = fileURLToPath(new URL("../index.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/teams-server.js", import.meta.url));

// Every server this file starts lists its tabs in a temporary folder, never
// the real one (Jarvis #1131).
process.env.CHROME_MCP_STATE_DIR = mkdtempSync(join(tmpdir(), "chrome-mcp-teams-state-"));
process.once("exit", () => rmSync(process.env.CHROME_MCP_STATE_DIR, { recursive: true, force: true }));

describe("what counts as Teams", () => {
  test("the three Teams hosts, their subdomains and msteams: links", () => {
    for (const url of [
      "https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0",
      "https://teams.cloud.microsoft/",
      "https://teams.live.com/meet/123",
      "https://emea.teams.microsoft.com/v2/",
      "https://x.y.teams.live.com",
      "msteams:/l/chat/0/0?users=a@b.c",
      "MSTEAMS://teams.microsoft.com/l/call/0/0",
    ]) assert.equal(isTeamsUrl(url), true, url);
  });

  test("case, a trailing dot, a port, a missing scheme and wrappers do not hide Teams", () => {
    for (const url of [
      "HTTPS://TEAMS.MICROSOFT.COM/",
      "https://teams.microsoft.com./l/x",
      "https://teams.microsoft.com:443/x",
      "teams.microsoft.com/l/meetup-join/x",
      "teams.microsoft.com:443/x",
      "  https://teams.live.com  ",
      "view-source:https://teams.microsoft.com/",
      "blob:https://teams.microsoft.com/0b1f",
      "https://user@teams.microsoft.com/",
    ]) assert.equal(isTeamsUrl(url), true, url);
  });

  test("look-alikes and other Microsoft sites are not Teams", () => {
    for (const url of [
      "https://notteams.microsoft.com/",
      "https://teams.microsoft.com.evil.example/",
      "https://outlook.office.com/mail/",
      "https://www.microsoft.com/en-us/microsoft-teams/",
      "https://example.com/?next=https://teams.microsoft.com/",
      "about:blank",
      "",
      undefined,
    ]) assert.equal(isTeamsUrl(url), false, String(url));
  });

  test("the host list is a frozen constant, and a test host only adds to it", () => {
    assert.deepEqual([...TEAMS_HOSTS], ["teams.microsoft.com", "teams.cloud.microsoft", "teams.live.com"]);
    assert.deepEqual([...TEAMS_SCHEMES], ["msteams:"]);
    assert.throws(() => { TEAMS_HOSTS.length = 0; });
    assert.equal(isTeamsUrl("http://teams.test/x"), false);
    assert.equal(isTeamsUrl("http://teams.test/x", ["teams.test"]), true);
    assert.equal(isTeamsUrl("https://teams.microsoft.com/", ["teams.test"]), true);
    assert.deepEqual(newSession().extraTeamsHosts, []);
  });

  test("nothing in production turns the block off: no environment variable, flag or tool argument", () => {
    const source = readFileSync(ENTRY, "utf8");
    // Exactly these, each read by name (#1131 adds the tab limits). None of
    // them is the Teams state, and nothing reads the environment by a computed name.
    assert.deepEqual([...new Set(source.match(/process\.env\.\w+/g))].sort(), [
      "process.env.CDP_ENDPOINT",
      "process.env.CHROME_MCP_BLANK_IDLE_MS",
      "process.env.CHROME_MCP_DISCONNECT_AFTER_MS",
      "process.env.CHROME_MCP_STATE_DIR",
      "process.env.CHROME_MCP_TAB_IDLE_MS",
    ]);
    assert.doesNotMatch(source, /process\.env(?!\.\w)/);
    assert.doesNotMatch(source, /process\.env\.\w*TEAMS/i);
    assert.doesNotMatch(source, /argv[^\n]*teams/i);
    const schema = source.slice(source.indexOf("const tools = ["), source.indexOf("// TOOL HANDLERS"));
    assert.doesNotMatch(schema, /teams/i);
  });

  test("the refusal says why and names the Microsoft 365 connector", () => {
    const text = teamsRefusal("https://teams.microsoft.com/l/x");
    assert.match(text, /^BLOCKED: https:\/\/teams\.microsoft\.com\/l\/x is Microsoft Teams/);
    assert.match(text, /camera/);
    assert.match(text, /Microsoft 365 connector/);
  });

  test("a call that failed only on the block reads as the refusal, and other results keep their content", () => {
    const failed = withTeamsBlocks(
      { content: [{ type: "text", text: "Error: page.goto: net::ERR_BLOCKED_BY_CLIENT at http://x/" }], isError: true },
      { teamsBlocked: ["https://teams.microsoft.com/a", "https://teams.microsoft.com/a"] });
    assert.equal(failed.isError, undefined);
    assert.equal(failed.content.length, 1);
    assert.match(failed.content[0].text, /^BLOCKED: https:\/\/teams\.microsoft\.com\/a/);
    const session = { teamsBlocked: ["https://teams.live.com/x"] };
    const ok = withTeamsBlocks({ content: [{ type: "text", text: "Clicked" }] }, session);
    assert.equal(ok.content[0].text, "Clicked");
    assert.match(ok.content[1].text, /teams\.live\.com/);
    assert.deepEqual(session.teamsBlocked, []);
    const clean = { content: [{ type: "text", text: "x" }] };
    assert.equal(withTeamsBlocks(clean, { teamsBlocked: [] }), clean);
  });
});

// ------------------------------------------------------------
// Against a throwaway headless browser
// ------------------------------------------------------------

function findHeadlessBrowser() {
  if (process.env.CHROME_BIN) return { bin: process.env.CHROME_BIN, args: ["--headless=new"] };
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH
    || join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  try {
    for (const dir of readdirSync(cache).filter((d) => /^chromium_headless_shell-\d+$/.test(d)).sort().reverse()) {
      for (const sub of readdirSync(join(cache, dir)).filter((d) => d.startsWith("chrome-headless-shell"))) {
        const bin = join(cache, dir, sub, "chrome-headless-shell");
        if (existsSync(bin)) return { bin, args: [] };
      }
    }
  } catch { /* no Playwright browser cache */ }
  try { const bin = chromium.executablePath(); if (existsSync(bin)) return { bin, args: ["--headless=new"] }; } catch { /* none */ }
  return null;
}

const BROWSER = findHeadlessBrowser();
const text = (result) => result.content.map((c) => c.text ?? "").join("\n");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// The local stand-in for every site. Each request is logged by host and path,
// so "the Teams page did not load" is proved by the Teams host never being hit.
function startSite() {
  const hits = [];
  const server = createServer((req, res) => {
    const host = String(req.headers.host || "").split(":")[0];
    const url = new URL(req.url, `http://${host}`);
    hits.push({ host, path: url.pathname });
    const html = (body) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(body); };
    const teams = (path) => `http://teams.test:${port}${path}`;
    if (host === "teams.test" || host.endsWith(".teams.test")) return html("<title>FAKE TEAMS</title>fake teams");
    switch (url.pathname) {
      case "/redirect": res.writeHead(302, { Location: teams("/from-redirect") }); return res.end();
      case "/redirect-new-tab": res.writeHead(302, { Location: teams("/from-new-tab-redirect") }); return res.end();
      case "/redirect-popup": res.writeHead(302, { Location: teams("/from-popup-redirect") }); return res.end();
      case "/js-redirect": return html(`<title>js</title><script>setTimeout(() => { location.href = ${JSON.stringify(teams("/from-js-redirect"))}; }, 100)</script>`);
      case "/later": return html(`<title>later</title><script>setTimeout(() => { location.href = ${JSON.stringify(teams("/" + url.searchParams.get("tag")))}; }, 300)</script>`);
      case "/links": return html(`<title>links</title>
        <a id="direct" href="${teams("/direct-link")}">direct</a>
        <a id="direct-new-tab" target="_blank" href="http://app.teams.test:${port}/direct-new-tab-link"><span id="inner">inner</span></a>
        <a id="msteams" href="msteams:/l/chat/0/0">app link</a>
        <a id="via-redirect" href="http://safe.test:${port}/redirect">via redirect</a>
        <a id="popup-redirect" target="_blank" href="http://safe.test:${port}/redirect-popup">popup via redirect</a>
        <button id="window-open" onclick="window.open(${JSON.stringify(teams("/from-window-open")).replace(/"/g, "&quot;")})">open</button>
        <button id="script-nav" onclick="location.href=${JSON.stringify(teams("/from-script-click")).replace(/"/g, "&quot;")}">go</button>
        <a id="safe" href="http://safe.test:${port}/plain">safe</a>`);
      default: return html("<title>plain</title>plain");
    }
  });
  let port;
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    port = server.address().port;
    resolve({ server, port, hits, teamsHits: (path) => hits.filter((h) => h.host.endsWith("teams.test") && (!path || h.path === path)) });
  }));
}

// Teardown never throws and never waits for ever: a child that ignores
// SIGTERM gets SIGKILL, and its pipes are dropped so a grandchild that still
// holds one cannot keep this test process alive.
async function stopChild(child, graceMs = 5000) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    const hard = setTimeout(() => child.kill("SIGKILL"), graceMs);
    let giveUp;
    await Promise.race([exited, new Promise((r) => { giveUp = setTimeout(r, graceMs * 2); })]);
    clearTimeout(hard);
    clearTimeout(giveUp);
  }
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
  child.unref();
}

// A browser's helper processes can still be writing to the profile as it
// exits (ENOTEMPTY on Linux). Retry, then leave the folder rather than fail.
function removeQuietly(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.error(`teams.test: left ${dir} behind (${error.code})`);
  }
}

function closeSite(site) {
  if (!site) return;
  site.server.closeAllConnections();
  site.server.close();
}

// One small headless browser for the whole file. It resolves the test hosts
// to the local server and every other name to nothing.
async function startBrowser() {
  const profile = mkdtempSync(join(tmpdir(), "chrome-mcp-teams-test-"));
  const rules = "MAP teams.test 127.0.0.1, MAP *.teams.test 127.0.0.1, MAP safe.test 127.0.0.1, MAP * ~NOTFOUND";
  let child;
  const stop = async () => {
    try { await stopChild(child); } finally { removeQuietly(profile); }
  };
  try {
    child = spawn(BROWSER.bin, [...BROWSER.args, "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check", `--host-resolver-rules=${rules}`, "about:blank"],
      { stdio: ["ignore", "ignore", "pipe"] });
    const ws = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("headless browser did not start")), 60000);
      child.stderr.on("data", (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`headless browser exited ${code}`)); });
    });
    const endpoint = `http://127.0.0.1:${new URL(ws).port}`;
    return {
      endpoint,
      targets: async () => (await (await fetch(`${endpoint}/json/list`)).json()).filter((t) => t.type === "page"),
      openUnownedTab: async (url) => (await fetch(`${endpoint}/json/new?${url}`, { method: "PUT" })).json(),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

// `settings` is the path of the settings file the test wrote (see
// writeSettings). Without one the server has no settings file: the block is off.
const settingsArgs = (settings) => (settings ? ["--settings", settings] : []);

async function connectStdio(endpoint, settings) {
  const client = new Client({ name: "teams-test", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [FIXTURE, "--stdio", ...settingsArgs(settings)],
    env: { ...process.env, CDP_ENDPOINT: endpoint }, stderr: "ignore",
  }));
  return { client, stop: () => client.close().catch(() => {}) };
}

async function connectHttp(endpoint, settings, headers = {}) {
  const port = 32000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [FIXTURE, "--http", String(port), ...settingsArgs(settings)],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, CDP_ENDPOINT: endpoint } });
  const client = new Client({ name: "teams-test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers } });
  const stop = async () => {
    try {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    } finally {
      await stopChild(child);
    }
  };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 60000);
      child.stderr.on("data", (d) => { if (String(d).includes("serving every session")) { clearTimeout(timer); resolve(); } });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
    });
    await client.connect(transport);
    return { client, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

// A whole-suite limit, so a stuck browser call fails the run instead of hanging it.
describe("the Teams block, against a throwaway headless browser", { skip: BROWSER ? false : "no headless browser installed", timeout: 180000 }, () => {
  let site, browser, settingsDir, settingsOn;
  before(async () => {
    site = await startSite(); browser = await startBrowser();
    settingsDir = mkdtempSync(join(tmpdir(), "chrome-mcp-teams-settings-"));
    settingsOn = writeSettings(settingsDir, "on.json", { teams_block: "on" });
  }, { timeout: 90000 });
  after(async () => {
    try { await browser?.stop(); } finally { closeSite(site); removeQuietly(settingsDir); }
  });

  // The block is on only because the test wrote a settings file that says so.
  // The http server is also sent headers that try to switch it off.
  const offHeaders = { "x-teams-block": "off", "teams-block": "off", "x-teams-block-off": "1" };
  for (const [mode, connect] of [
    ["stdio", (endpoint) => connectStdio(endpoint, settingsOn)],
    ["http", (endpoint) => connectHttp(endpoint, settingsOn, offHeaders)],
  ]) {
    describe(`in ${mode} mode`, () => {
      let server, call, base, teams, unowned;
      before(async () => {
        base = `http://safe.test:${site.port}`;
        teams = (path) => `http://teams.test:${site.port}${path}`;
        // A tab no session owns, open before the server starts.
        unowned = await browser.openUnownedTab(`${base}/plain`);
        server = await connect(browser.endpoint);
        call = async (name, args = {}) => text(await server.client.callTool({ name, arguments: args }));
        await call("chrome_navigate", { url: `${base}/plain` });
        site.hits.length = 0;
      });
      after(async () => { await server?.stop(); });

      test("asking for a Teams link is refused, and no tab loads Teams", async () => {
        const before = await browser.targets();
        for (const url of [teams("/asked"), `http://app.teams.test:${site.port}/asked`, "msteams:/l/chat/0/0", "https://teams.microsoft.com/l/meetup-join/x"]) {
          assert.match(await call("chrome_navigate", { url }), /^BLOCKED: .* is Microsoft Teams/, url);
          assert.match(await call("chrome_tabs", { action: "new", url }), /^BLOCKED: .* is Microsoft Teams/, url);
        }
        const known = new Set(before.map((t) => t.id));
        assert.deepEqual((await browser.targets()).filter((t) => !known.has(t.id)), [], "no new tab was opened");
        assert.deepEqual(site.teamsHits(), []);
        assert.match(await call("chrome_page_info"), /URL: http:\/\/safe\.test:\d+\/plain/);
      });

      test("no tool argument or header switches the block off", async () => {
        const url = teams("/argument");
        const off = { teams_block: "off", teamsBlock: false, extraTeamsHosts: [], enabled: false };
        assert.match(await call("chrome_navigate", { url, ...off }), /^BLOCKED: .* is Microsoft Teams/);
        assert.match(await call("chrome_tabs", { action: "new", url, ...off }), /^BLOCKED: .* is Microsoft Teams/);
        assert.deepEqual(site.teamsHits(), []);
      });

      test("a redirect to Teams in the session's tab is blocked before Teams loads, and the result says why", async () => {
        const result = await call("chrome_navigate", { url: `${base}/redirect` });
        assert.match(result, /^BLOCKED: http:\/\/teams\.test:\d+\/from-redirect is Microsoft Teams/);
        assert.doesNotMatch(result, /^Error/);
        assert.match(await call("chrome_tabs", { action: "new", url: `${base}/redirect-new-tab` }), /^BLOCKED: .*from-new-tab-redirect/);
        await call("chrome_navigate", { url: `${base}/js-redirect` });
        await pause(600);
        assert.match(await call("chrome_page_info"), /BLOCKED: .*from-js-redirect is Microsoft Teams/);
        assert.deepEqual(site.teamsHits(), []);
      });

      test("clicking a link to Teams in the session's tab does not load Teams", async () => {
        const known = new Set((await browser.targets()).map((t) => t.id));
        for (const selector of ["#direct", "#inner", "#msteams"]) {
          await call("chrome_navigate", { url: `${base}/links` });
          assert.match(await call("chrome_click", { selector }), /^BLOCKED: .* is Microsoft Teams/, selector);
          await pause(300);
          assert.deepEqual(site.teamsHits(), [], selector);
        }
        // Clicks whose way to Teams is a redirect, a script or a popup.
        for (const selector of ["#via-redirect", "#script-nav", "#popup-redirect", "#window-open"]) {
          await call("chrome_navigate", { url: `${base}/links` });
          const clicked = await call("chrome_click", { selector });
          await pause(800);
          const next = await call("chrome_page_info");
          assert.match(`${clicked}\n${next}`, /BLOCKED: .* is Microsoft Teams/, selector);
          assert.deepEqual(site.teamsHits(), [], selector);
        }
        assert.deepEqual(site.teamsHits(), []);
        // A popup whose first page was blocked is closed: the clicks leave no new tab.
        assert.deepEqual((await browser.targets()).filter((t) => !known.has(t.id)), []);
        // A safe link still works.
        await call("chrome_navigate", { url: `${base}/links` });
        await call("chrome_click", { selector: "#safe" });
        await pause(300);
        assert.match(await call("chrome_page_info"), /URL: http:\/\/safe\.test:\d+\/plain/);
      });

      test("a tab the session does not own is never blocked", async () => {
        const tag = `other-${mode}`;
        // The tab opened before the server started, and one opened while the
        // session works, both go to the Teams stand-in on their own.
        const later = await browser.openUnownedTab(`${base}/later?tag=${tag}-after`);
        // The test drives the unowned tab over a CDP connection of its own,
        // as a person would, never through the server.
        const cdp = await chromium.connectOverCDP(browser.endpoint);
        try {
          const context = cdp.contexts()[0];
          const unownedPage = (await Promise.all(context.pages().map(async (p) => {
            const s = await context.newCDPSession(p);
            try { return (await s.send("Target.getTargetInfo")).targetInfo.targetId === unowned.id ? p : null; } finally { await s.detach(); }
          }))).find(Boolean);
          assert.ok(unownedPage, "found the unowned tab");
          await call("chrome_navigate", { url: `${base}/links` });
          await unownedPage.goto(teams(`/${tag}-before`));
          await pause(800);
          await call("chrome_click", { selector: "#script-nav" });
          await pause(500);
        } finally { await cdp.close(); }
        assert.equal(site.teamsHits(`/${tag}-before`).length, 1, "the tab open before the server was not blocked");
        assert.equal(site.teamsHits(`/${tag}-after`).length, 1, "the tab opened during the session was not blocked");
        assert.equal(site.teamsHits("/from-script-click").length, 0, "the session's own tab still was");
        await fetch(`${browser.endpoint}/json/close/${later.id}`);
      });

      test("selecting a tab that is on Teams is refused", async () => {
        await call("chrome_navigate", { url: `${base}/plain` });
        const tabs = await call("chrome_tabs", { action: "list" });
        const line = tabs.split("\n").find((l) => l.includes(`/other-${mode}-before`));
        assert.ok(line, tabs);
        const index = Number(line.match(/\[(\d+)\]/)[1]);
        assert.match(await call("chrome_tabs", { action: "select", index }), /^BLOCKED: .* is Microsoft Teams/);
        assert.match(await call("chrome_page_info"), /URL: http:\/\/safe\.test/);
        await fetch(`${browser.endpoint}/json/close/${unowned.id}`);
      });
    });
  }

  describe("with no settings file the block is off", () => {
    let server, call, base, teams;
    // The headers and arguments try to switch the block on. They must change nothing.
    const onHeaders = { "x-teams-block": "on", "teams-block": "on" };
    before(async () => {
      base = `http://safe.test:${site.port}`;
      teams = (path) => `http://teams.test:${site.port}${path}`;
      server = await connectHttp(browser.endpoint, null, onHeaders);
      call = async (name, args = {}) => text(await server.client.callTool({ name, arguments: args }));
      await call("chrome_navigate", { url: `${base}/plain` });
      site.hits.length = 0;
    });
    after(async () => { await server?.stop(); });

    test("navigating to a Teams host is not refused, and the page loads", async () => {
      const result = await call("chrome_navigate", { url: teams("/off-navigate"), teams_block: "on" });
      assert.doesNotMatch(result, /BLOCKED|Microsoft Teams/);
      assert.equal(site.teamsHits("/off-navigate").length, 1, "the request reached the stand-in host");
      assert.match(await call("chrome_page_info"), /Title: FAKE TEAMS/);
    });

    test("a new tab at a Teams host, a click on a link to Teams and a redirect to Teams are not blocked", async () => {
      const opened = await call("chrome_tabs", { action: "new", url: teams("/off-new-tab"), teams_block: "on" });
      assert.doesNotMatch(opened, /BLOCKED|Microsoft Teams/);
      assert.equal(site.teamsHits("/off-new-tab").length, 1);

      await call("chrome_navigate", { url: `${base}/links` });
      const clicked = await call("chrome_click", { selector: "#direct" });
      assert.doesNotMatch(clicked, /BLOCKED|Microsoft Teams/);
      await pause(500);
      assert.equal(site.teamsHits("/direct-link").length, 1);

      const redirected = await call("chrome_navigate", { url: `${base}/redirect` });
      assert.doesNotMatch(redirected, /BLOCKED|Microsoft Teams/);
      await pause(300);
      assert.equal(site.teamsHits("/from-redirect").length, 1);
    });

    test("selecting a tab that is on Teams is not refused", async () => {
      await call("chrome_tabs", { action: "new", url: teams("/off-select"), teams_block: "on" });
      await call("chrome_tabs", { action: "new", url: `${base}/plain` });
      const tabs = await call("chrome_tabs", { action: "list" });
      const line = tabs.split("\n").find((l) => l.includes("/off-select"));
      assert.ok(line, tabs);
      const index = Number(line.match(/\[(\d+)\]/)[1]);
      assert.match(await call("chrome_tabs", { action: "select", index }), /^Switched to tab \d+/);
    });
  });

  // The request-level guard is a second CDP connection. A counting proxy sits
  // between the server and the browser, so "no extra connection" is a number.
  describe("the request-level guard's connection", () => {
    for (const [state, settings, connections] of [["off", false, 1], ["on", true, 2]]) {
      test(`with the block ${state}, the server holds ${connections} browser connection(s)`, async () => {
        const proxy = await startCountingProxy(browser.endpoint);
        let server;
        try {
          server = await connectHttp(proxy.endpoint, settings ? settingsOn : null);
          await server.client.callTool({ name: "chrome_navigate", arguments: { url: `http://safe.test:${site.port}/plain` } });
          await pause(300);
          assert.equal(proxy.browserSockets(), connections);
        } finally {
          await server?.stop();
          await proxy.stop();
        }
      });
    }
  });
});

function writeSettings(dir, name, content) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(content));
  return path;
}

// An HTTP and WebSocket pass-through to the browser that counts the
// WebSocket connections made to the browser endpoint. It rewrites the
// browser's own address in /json/version so clients dial the proxy.
function startCountingProxy(target) {
  const targetPort = Number(new URL(target).port);
  let browserSockets = 0;
  const open = new Set();
  const server = createServer((req, res) => {
    const upstream = httpRequest({ host: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers: req.headers }, (back) => {
      const chunks = [];
      back.on("data", (c) => chunks.push(c));
      back.on("end", () => {
        const body = Buffer.from(Buffer.concat(chunks).toString("utf8").replaceAll(`127.0.0.1:${targetPort}`, `127.0.0.1:${server.address().port}`));
        const headers = { ...back.headers, "content-length": body.length };
        res.writeHead(back.statusCode, headers);
        res.end(body);
      });
    });
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url.startsWith("/devtools/browser/")) browserSockets++;
    const upstream = tcpConnect(targetPort, "127.0.0.1", () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    for (const sock of [socket, upstream]) { open.add(sock); sock.on("close", () => open.delete(sock)); sock.on("error", () => sock.destroy()); }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    endpoint: `http://127.0.0.1:${server.address().port}`,
    browserSockets: () => browserSockets,
    stop: async () => { for (const sock of open) sock.destroy(); server.closeAllConnections(); server.close(); },
  })));
}
