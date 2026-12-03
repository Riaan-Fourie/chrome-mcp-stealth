// Agent tabs have an owner and a short life (Jarvis #1131), against real server
// processes.
//
// Each case starts the real entry point (or the test fixture, to switch the
// Teams block on through a settings file it writes) as its own process, with a
// temporary HOME and a temporary state folder, against a throwaway headless
// browser (test/fixtures/browser.js), never the Chrome on 9222. The page list
// is read from the browser itself. Time rules run with short limits.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { BROWSER, startBrowser, startSite, startProxy, stopChild, waitFor, pause, removeQuietly } from "./fixtures/browser.js";

const ENTRY = fileURLToPath(new URL("../index.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/teams-server.js", import.meta.url));
const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));
const NO_TAB = "This session has no tab. Call chrome_navigate with a URL, or chrome_tabs new."; // #1129 decision 5
const text = (result) => result.content.map((c) => c.text ?? "").join("\n");

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

function deadPid() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    child.once("exit", () => resolve(child.pid));
  });
}

// MCP over a child process's own pipes, so the test decides when stdin closes.
class ChildStdioTransport {
  constructor(child) { this.child = child; this.buffer = new ReadBuffer(); }
  async start() {
    this.child.stdout.on("data", (chunk) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message);
    });
  }
  async send(message) { this.child.stdin.write(serializeMessage(message)); }
  async close() { this.onclose?.(); }
}

describe("tab ownership, against spawned servers", { skip: BROWSER ? false : "no headless browser installed", timeout: 300000 }, () => {
  let browser, site, stateDir, settingsDir, watched;
  const started = [];
  const homes = [];

  before(async () => {
    site = await startSite();
    browser = await startBrowser();
    stateDir = mkdtempSync(join(tmpdir(), "chrome-mcp-lifecycle-state-"));
    settingsDir = mkdtempSync(join(tmpdir(), "chrome-mcp-lifecycle-settings-"));
    watched = await browser.openUnownedTab(site.url("/plain?tag=watched"));
    await waitFor(() => site.count("site.test", "/plain", "watched") === 1, { what: "the watched tab to load" });
  }, { timeout: 90000 });

  after(async () => {
    try { for (const server of started) await stopChild(server.child); } finally {
      await browser?.stop();
      site?.stop();
      for (const dir of [stateDir, settingsDir, ...homes]) removeQuietly(dir);
    }
  });

  // A server process with a temporary HOME (no real settings file) and the
  // temporary state folder. Resolves once it has written its start line.
  async function startServer({ endpoint = browser.endpoint, env = {}, entry = ENTRY, args = [], stdio = false } = {}) {
    const home = mkdtempSync(join(tmpdir(), "chrome-mcp-lifecycle-home-"));
    homes.push(home);
    const port = stdio ? null : await freePort();
    const argv = stdio ? [entry, ...(entry === FIXTURE ? ["--stdio"] : []), ...args] : [entry, "--http", String(port), ...args];
    const child = spawn(process.execPath, argv, {
      stdio: ["pipe", stdio ? "pipe" : "ignore", "pipe"],
      env: { ...process.env, HOME: home, CDP_ENDPOINT: endpoint, CHROME_MCP_STATE_DIR: stateDir, ...env },
    });
    const server = { child, port, lines: [], exited: new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))) };
    started.push(server);
    let partial = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop();
      server.lines.push(...parts.filter(Boolean));
    });
    await waitFor(() => server.lines.some((l) => l.startsWith("chrome-mcp: serving")) || child.exitCode !== null, { timeout: 20000, what: "the start line" });
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}:\n${server.lines.join("\n")}`);
    server.stop = async () => { await stopChild(child); };
    return server;
  }

  async function httpSession(server) {
    const client = new Client({ name: "tab-lifecycle-test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`));
    await client.connect(transport);
    return {
      call: (name, args = {}) => client.callTool({ name, arguments: args }),
      text: async (name, args = {}) => text(await client.callTool({ name, arguments: args })),
      end: async () => { await transport.terminateSession(); await client.close(); }, // an HTTP DELETE
      kill: async () => { await client.close(); }, // gone, with no DELETE
      listTools: () => client.listTools(),
    };
  }

  const pageIds = async () => new Set((await browser.pages()).map((p) => p.id));
  const added = async (before) => (await browser.pages()).filter((p) => !before.has(p.id));
  const withTag = async (tag) => (await browser.pages()).filter((p) => p.url.includes(`tag=${tag}`));

  test("criteria 5 to 9: only chrome_navigate and chrome_tabs new make a tab", async () => {
    const server = await startServer();
    try {
      // 5: connect and list tools, no call.
      let before = await pageIds();
      const idle = await httpSession(server);
      assert.equal((await idle.listTools()).tools.length, 11);
      await idle.end();
      await pause(1000);
      assert.deepEqual(await pageIds(), before, "no tab opened");
      assert.equal(server.lines.filter((l) => l.startsWith("chrome-mcp: connected to Chrome")).length, 0, "the server did not even connect");

      // 6: a first call of chrome_tabs list, chrome_set_mode, select or close.
      const scratch = await browser.openUnownedTab(site.url("/plain?tag=scratch"));
      await waitFor(async () => (await withTag("scratch")).length === 1, { what: "the scratch tab" });
      for (const [name, args] of [["chrome_tabs", { action: "list" }], ["chrome_set_mode", { mode: "stealth" }], ["chrome_tabs", { action: "select", index: 0 }]]) {
        const s = await httpSession(server);
        before = await pageIds();
        await s.text(name, args);
        assert.deepEqual(await pageIds(), before, `a first ${name} ${args.action ?? args.mode} opened no tab`);
        await s.end();
      }
      const finder = await httpSession(server);
      const list = await waitFor(async () => {
        const l = await finder.text("chrome_tabs", { action: "list" });
        return l.includes("tag=scratch") && l;
      }, { what: "the scratch tab in the list" });
      const index = Number(list.split("\n").find((l) => l.includes("tag=scratch")).match(/\[(\d+)\]/)[1]);
      await finder.end();
      const closer = await httpSession(server);
      before = await pageIds();
      assert.equal(await closer.text("chrome_tabs", { action: "close", index }), `Closed tab ${index}`);
      const expected = new Set(before);
      expected.delete(scratch.id);
      assert.deepEqual(await pageIds(), expected, "a first chrome_tabs close closed that tab and opened none");
      await closer.end();

      // 9: every call that acts on the page, with no tab.
      const none = await httpSession(server);
      before = await pageIds();
      for (const [name, args] of [
        ["chrome_snapshot", {}], ["chrome_screenshot", {}], ["chrome_click", { selector: "#x" }], ["chrome_type", { text: "x" }],
        ["chrome_evaluate", { expression: "1" }], ["chrome_scroll", { direction: "down" }], ["chrome_page_info", {}], ["chrome_wait", { selector: "#x" }],
      ]) assert.equal(await none.text(name, args), NO_TAB, name);
      assert.equal(await none.text("chrome_wait", { timeout: 50 }), "Waited 50ms", "a wait for time alone needs no tab");
      assert.deepEqual(await pageIds(), before, "no tab opened");
      await none.end();

      // 7 and 8: a first chrome_tabs new with a URL, and a first chrome_navigate.
      for (const [name, args, tag] of [["chrome_tabs", { action: "new" }, "first-new"], ["chrome_navigate", {}, "first-navigate"]]) {
        const s = await httpSession(server);
        before = await pageIds();
        const url = site.url(`/plain?tag=${tag}`);
        await s.text(name, { ...args, url });
        const opened = await added(before);
        assert.equal(opened.length, 1, `${name}: exactly one tab`);
        assert.equal(opened[0].url, url);
        await s.end();
      }
    } finally {
      await server.stop();
    }
  });

  test("criteria 10 and 26: a DELETE closes the session's tabs and popup and nothing else, with one log line each, host only", async () => {
    const server = await startServer();
    try {
      const a = await httpSession(server);
      const b = await httpSession(server);
      await a.text("chrome_tabs", { action: "new", url: site.url("/plain?tag=a-secret-path") });
      await a.text("chrome_tabs", { action: "new", url: site.url("/opener?tag=a-secret-opener") });
      await a.text("chrome_click", { selector: "#blank" });
      await waitFor(async () => (await withTag("a-secret-opener")).length === 2, { what: "the popup" });
      await b.text("chrome_navigate", { url: site.url("/plain?tag=b-stays") });
      const before = await browser.pages();
      assert.equal(before.filter((p) => p.url.includes("tag=a-secret")).length, 3);
      const others = before.filter((p) => !p.url.includes("tag=a-secret")).map((p) => `${p.id} ${p.url}`).sort();

      await a.end();
      await waitFor(async () => (await withTag("a-secret")).length === 0, { timeout: 10000, what: "A's three tabs to close" });
      assert.deepEqual((await browser.pages()).map((p) => `${p.id} ${p.url}`).sort(), others, "no other tab changed");

      const ended = await waitFor(() => server.lines.find((l) => / ended \(DELETE from the client\): closed 3 of its 3 tab\(s\)$/.test(l)), { what: "the session end line" });
      const label = ended.match(/session (\S+) ended/)[1];
      assert.equal(server.lines.filter((l) => l.startsWith("chrome-mcp: closed tab ") && l.endsWith(`(session ended, session ${label})`)).length, 3);
      for (const line of server.lines.filter((l) => l.startsWith("chrome-mcp: closed tab "))) {
        assert.match(line, /^chrome-mcp: closed tab [0-9A-F]{8} on site\.test:\d+ \(/, line);
      }
      assert.equal(server.lines.filter((l) => l.startsWith("chrome-mcp: connected to Chrome")).length, 1);
      for (const line of server.lines) assert.doesNotMatch(line, /secret|tag=|\/plain|\/opener|\/popup/, line);
      await b.end();
    } finally {
      await server.stop();
    }
  });

  test("criterion 11: a stdio server closes its tabs and exits when its stdin closes", async () => {
    const server = await startServer({ stdio: true });
    const client = new Client({ name: "tab-lifecycle-test", version: "0" });
    await client.connect(new ChildStdioTransport(server.child));
    await client.callTool({ name: "chrome_navigate", arguments: { url: site.url("/plain?tag=stdio-1") } });
    await client.callTool({ name: "chrome_tabs", arguments: { action: "new", url: site.url("/plain?tag=stdio-2") } });
    assert.equal((await withTag("stdio-")).length, 2);
    server.child.stdin.end();
    const { code } = await Promise.race([server.exited, pause(10000).then(() => ({ code: "still running" }))]);
    assert.equal(code, 0);
    assert.equal((await withTag("stdio-")).length, 0, "its tabs closed");
    assert.ok(server.lines.includes("chrome-mcp: stopping (stdin closed): closed 2 of 2 tab(s)"), server.lines.join("\n"));
  });

  for (const signal of ["SIGTERM", "SIGINT"]) {
    test(`criterion 19: on ${signal} the server closes its tabs within 5 seconds, removes its state file and exits`, async () => {
      const server = await startServer();
      const s = await httpSession(server);
      await s.text("chrome_tabs", { action: "new", url: site.url(`/plain?tag=${signal}-1`) });
      await s.text("chrome_tabs", { action: "new", url: site.url(`/plain?tag=${signal}-2`) });
      const file = join(stateDir, `owned-${server.child.pid}.json`);
      const listed = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(listed.pid, server.child.pid);
      assert.equal(listed.cdpEndpoint, browser.endpoint);
      assert.deepEqual(new Set(listed.targets), new Set((await withTag(`${signal}-`)).map((p) => p.id)));

      const sent = Date.now();
      server.child.kill(signal);
      const { code } = await Promise.race([server.exited, pause(10000).then(() => ({ code: "still running" }))]);
      const took = Date.now() - sent;
      assert.equal(code, 0);
      assert.ok(took < 5000, `took ${took} ms`);
      assert.equal((await withTag(`${signal}-`)).length, 0, "its tabs closed");
      assert.equal(existsSync(file), false, "its state file is gone");
      assert.ok(server.lines.includes(`chrome-mcp: stopping (${signal}): closed 2 of 2 tab(s)`), server.lines.join("\n"));
      await s.kill();
    });
  }

  test("criteria 20 and 21: a server that starts closes a dead server's listed tabs; a live server's file and another endpoint's are untouched", async () => {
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
      const deadFile = write(deadA, browser.endpoint, [dead.id, "0000000000000000000000000000NONE"]);
      const otherFile = write(deadB, "http://127.0.0.1:1", [otherEndpoint.id]);
      const liveFile = write(live.pid, browser.endpoint, [liveListed.id]);
      const [otherText, liveText] = [readFileSync(otherFile, "utf8"), readFileSync(liveFile, "utf8")];

      const server = await startServer(); // no session, no call
      try {
        await waitFor(() => !existsSync(deadFile), { what: "the dead server's file to go" });
        assert.equal((await withTag("dead-listed")).length, 0, "the dead server's tab closed");
        assert.equal((await withTag("other-endpoint")).length, 1);
        assert.equal(readFileSync(otherFile, "utf8"), otherText);
        assert.equal((await withTag("live-listed")).length, 1);
        assert.equal(readFileSync(liveFile, "utf8"), liveText);
        assert.ok(server.lines.some((l) => l.startsWith(`chrome-mcp: closed tab ${dead.id.slice(0, 8)} on site.test:`) && l.endsWith(`(server ${deadA} ended)`)), server.lines.join("\n"));
      } finally {
        await server.stop();
      }
    } finally {
      live.kill();
      await browser.closeTab(otherEndpoint.id);
      await browser.closeTab(liveListed.id);
    }
  });

  test("criteria 22 and 23 (Teams block on): with no owned tab the server lets go of both its sockets, changes nothing, and the next call reconnects", async () => {
    const proxy = await startProxy(browser.endpoint);
    const on = join(settingsDir, "on.json");
    writeFileSync(on, JSON.stringify({ teams_block: "on" }));
    const server = await startServer({ endpoint: proxy.endpoint, entry: FIXTURE, args: ["--settings", on], env: { CHROME_MCP_DISCONNECT_AFTER_MS: "2000" } });
    try {
      assert.ok(server.lines.includes("chrome-mcp: Teams block on (settings file)"));
      const s = await httpSession(server);
      await s.text("chrome_navigate", { url: site.url("/plain?tag=disconnect") });
      await waitFor(() => proxy.openBrowserSockets() === 2, { what: "Playwright's socket and the guard's" });
      await s.end();
      await waitFor(async () => (await withTag("disconnect")).length === 0, { what: "its tab to close" });
      const pagesBefore = (await browser.pages()).map((p) => `${p.id} ${p.url}`).sort();

      await waitFor(() => server.lines.includes("chrome-mcp: disconnected from Chrome (no owned tab for 2 seconds)"), { what: "the disconnect line" });
      await waitFor(() => proxy.openBrowserSockets() === 0, { timeout: 5000, what: "both sockets to close" });
      assert.deepEqual((await browser.pages()).map((p) => `${p.id} ${p.url}`).sort(), pagesBefore, "Chrome and every tab unchanged");

      const t = await httpSession(server);
      assert.match(await t.text("chrome_navigate", { url: site.url("/plain?tag=reconnected") }), /^Navigated to .*tag=reconnected/);
      assert.equal(server.lines.filter((l) => l.startsWith("chrome-mcp: connected to Chrome")).length, 2);
      await waitFor(() => proxy.openBrowserSockets() === 2, { what: "the sockets again" });
      await t.end();
    } finally {
      await server.stop();
      await proxy.stop();
    }
  });

  test("criteria 12, 13 and 16, on the server's own minute check: a killed session's tabs close at their limits, and a silent session's next call is the note", { timeout: 120000 }, async () => {
    const server = await startServer({ env: { CHROME_MCP_TAB_IDLE_MS: "3000", CHROME_MCP_BLANK_IDLE_MS: "2000" } });
    try {
      assert.match(server.lines.find((l) => l.startsWith("chrome-mcp: serving")),
        new RegExp(`, tab idle 3 seconds, blank idle 2 seconds, cap 5 tabs per session, disconnect after 5 minutes, state dir ${stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)$`));
      const c = await httpSession(server);
      const silentUrl = site.url("/titled?tag=silent");
      await c.text("chrome_navigate", { url: silentUrl });
      const d = await httpSession(server);
      await d.text("chrome_navigate", { url: site.url("/titled?tag=killed") });
      const before = await pageIds();
      await d.text("chrome_tabs", { action: "new" });
      const [blank] = await added(before);
      assert.equal(blank.url, "about:blank");
      await d.kill(); // no DELETE

      const opened = Date.now();
      await waitFor(async () => {
        const ids = await pageIds();
        return (await withTag("silent")).length === 0 && (await withTag("killed")).length === 0 && !ids.has(blank.id);
      }, { timeout: 75000, interval: 500, what: "all three tabs to close at the minute check" });
      assert.ok(Date.now() - opened < 3000 + 60000 + 5000, "within a minute of the limit");

      const lines = server.lines.filter((l) => l.startsWith("chrome-mcp: closed tab "));
      assert.equal(lines.filter((l) => /\(no call for 3 seconds, session \S+\)$/.test(l)).length, 2, lines.join("\n"));
      assert.equal(lines.filter((l) => /^chrome-mcp: closed tab \S+ on about:blank \(blank, no call for 2 seconds, session \S+\)$/.test(l)).length, 1, lines.join("\n"));

      const snapshot = await c.call("chrome_snapshot");
      assert.deepEqual(snapshot.content, [{
        type: "text",
        text: `Tab closed after 3 seconds without a call. It was on ${silentUrl} (Titled silent). To go back, call chrome_navigate with that URL.`,
      }]);
      const back = await pageIds();
      assert.match(await c.text("chrome_navigate", { url: silentUrl }), /^Navigated to .*tag=silent/);
      assert.equal((await added(back)).length, 1);
      await c.end();
    } finally {
      await server.stop();
    }
  });

  test("a limit that is not a whole number of milliseconds stops the server at start, by name", async () => {
    for (const value of ["abc", "0", "1.5"]) {
      const child = spawn(process.execPath, [ENTRY, "--http", String(await freePort())], {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, CDP_ENDPOINT: browser.endpoint, CHROME_MCP_STATE_DIR: stateDir, CHROME_MCP_TAB_IDLE_MS: value },
      });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d; });
      const code = await new Promise((resolve) => child.once("exit", resolve));
      assert.notEqual(code, 0, value);
      assert.match(stderr, new RegExp(`CHROME_MCP_TAB_IDLE_MS must be a whole number of milliseconds above 0, got "${value.replace(".", "\\.")}"`));
    }
  });

  test("criterion 27: the tab nobody opened through a server was never closed, moved or reloaded", async () => {
    assert.equal((await browser.pages()).find((p) => p.id === watched.id)?.url, site.url("/plain?tag=watched"));
    assert.equal(site.count("site.test", "/plain", "watched"), 1);
  });
});

describe("criterion 28: tests never use the real browser or the real state folder", () => {
  test("the new tests use the agent Chrome's port only to say they never do, and every test that starts the server gives it a temporary state folder", () => {
    const read = (name) => readFileSync(join(TEST_DIR, name), "utf8");
    const code = (name) => read(name).split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    for (const name of ["tab-owners.test.js", "tab-lifecycle.test.js", "fixtures/browser.js"]) {
      assert.doesNotMatch(code(name), new RegExp(`\\b${9000 + 222}\\b`), name);
    }
    for (const name of ["http.test.js", "main-module.test.js", "network-buffer-cap.test.js", "teams.test.js", "tab-owners.test.js", "tab-lifecycle.test.js"]) {
      assert.match(read(name), /CHROME_MCP_STATE_DIR(:| =) (mkdtempSync\(|stateDir)/, name);
    }
    assert.match(read("teams-setting.test.js"), /HOME: home/, "teams-setting.test.js starts the server with a temporary HOME");
  });
});
