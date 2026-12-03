// Spike #1132: edge cases of the own-tabs patch, on one throwaway headless
// browser that this script starts and stops (never 9222 or 3140).
//   1. context.newPage() on a marked connection, with a hook that knows nothing of it.
//   2. chrome_tabs close when the session's tab is the server's only tab.
//   3. A prerendered page (speculation rules) in an owned tab, and its activation.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium } from "playwright-core";
import { BROWSER, startBrowser, stopChild, removeQuietly, pause, waitFor } from "../test/fixtures/browser.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STOCK = process.argv.includes("--stock");
const ONLY_PRERENDER = process.argv.includes("--only-prerender");
const say = (line) => console.log(line);
let PORT;
const site = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store", "Supports-Loading-Mode": "credentialed-prerender" });
  if (url.pathname === "/spec") return res.end(`<!doctype html><title>spec</title>
    <script type="speculationrules">{"prerender":[{"source":"list","urls":["/next"]}]}</script>
    <a id="next" href="/next">next</a>`);
  if (url.pathname === "/next") return res.end(`<!doctype html><title>next</title><p>next page</p><script>document.title = document.prerendering ? "next-prerendering" : "next";
    document.addEventListener("prerenderingchange", () => { document.title = "next-activated"; });</script>`);
  return res.end("<!doctype html><title>plain</title>plain");
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
PORT = site.address().port;
const base = `http://site.test:${PORT}`;

const browser = await startBrowser();
if (/:(9222|3140)$/.test(browser.endpoint)) throw new Error("refusing");
const { webSocketDebuggerUrl } = await (await fetch(`${browser.endpoint}/json/version`)).json();
const raw = new WebSocket(webSocketDebuggerUrl);
await new Promise((resolve) => { raw.onopen = resolve; });
let next = 0;
const pending = new Map();
raw.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((resolve) => { const id = ++next; pending.set(id, resolve); raw.send(JSON.stringify({ id, method, params })); });
const targets = async () => (await send("Target.getTargets")).targetInfos;

let server = null;
const stateDir = mkdtempSync(join(tmpdir(), "spike1132-edges-"));
let serverLog = "";
try {
  // 1. context.newPage() on a marked connection whose hook does not admit it.
  if (!ONLY_PRERENDER) {
  globalThis[Symbol.for("chrome-mcp.admitTarget")] = () => false;
  const marked = await chromium.connectOverCDP(browser.endpoint, { headers: { "x-chrome-mcp-own-tabs": "1" } });
  try {
    await marked.contexts()[0].newPage();
    say("1. context.newPage() on a marked connection: returned a page");
  } catch (error) {
    say(`1. context.newPage() on a marked connection: threw "${error.message.split("\n")[0]}"`);
  } finally { await marked.close(); delete globalThis[Symbol.for("chrome-mcp.admitTarget")]; }
  }

  // The patched server, as launchd runs it.
  const port = 33500 + Math.floor(Math.random() * 400);
  server = spawn(process.execPath, STOCK ? [join(ROOT, "spike", "stock-server.mjs"), String(port)] : [join(ROOT, "index.js"), "--http", String(port)],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, CDP_ENDPOINT: browser.endpoint, CHROME_MCP_STATE_DIR: stateDir } });
  server.stderr.on("data", (d) => { serverLog += d; });
  await waitFor(() => serverLog.includes("serving every session"), { timeout: 30000, what: "the server" });
  const client = new Client({ name: "edges", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
  await client.connect(transport);
  const text = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content.map((c) => c.text ?? "").join("\n");

  // 2. One owned tab in the whole server: can the session close it?
  if (!ONLY_PRERENDER) {
  await text("chrome_navigate", { url: `${base}/plain` });
  const list = await text("chrome_tabs", { action: "list" });
  const pagesInChrome = (await targets()).filter((t) => t.type === "page").length;
  say(`2. the server lists ${list.split("\n").length} tab(s); Chrome has ${pagesInChrome} page(s); chrome_tabs close -> "${await text("chrome_tabs", { action: "close", index: 0 })}"`);
  }

  // 3. Prerender in an owned tab.
  await text("chrome_navigate", { url: `${base}/spec` });
  say(`mode: ${STOCK ? "stock (hook admits every target)" : "patched (own tabs only)"}`);
  const pre = await waitFor(async () => (await targets()).find((t) => /\/next/.test(t.url)), { timeout: 10000, what: "a prerender target" }).catch(() => null);
  if (!pre) say("3a. no prerender target appeared in this browser (speculation rules prerender not available here)");
  else say(`3a. prerender target: ${JSON.stringify({ type: pre.type, subtype: pre.subtype, openerId: pre.openerId ?? null, attached: pre.attached })}`);
  const clicked = await Promise.race([text("chrome_click", { selector: "#next" }), pause(20000).then(() => "(chrome_click did not return in 20 s)")]);
  await pause(1500);
  const info = await Promise.race([text("chrome_page_info"), pause(20000).then(() => "(chrome_page_info did not return in 20 s)")]);
  say(`3b. after the click: ${clicked.split("\n")[0]} | page_info -> ${info.split("\n").slice(0, 2).join(" | ")}`);
  const after = (await targets()).filter((t) => t.type === "page").map((t) => `${t.url.replace(base, "")} subtype=${t.subtype ?? "-"} attached=${t.attached}`);
  say(`3c. Chrome's pages after the click: ${JSON.stringify(after)}`);
  await transport.terminateSession().catch(() => {});
  await client.close().catch(() => {});
} finally {
  if (server) await stopChild(server);
  raw.close();
  await browser.stop();
  removeQuietly(stateDir);
  site.closeAllConnections();
  site.close();
  writeFileSync(join(ROOT, "spike", "edges-server-log.txt"), serverLog.replace(/\/(Users|var)\/[^\s)]+/g, "<path>"));
}
