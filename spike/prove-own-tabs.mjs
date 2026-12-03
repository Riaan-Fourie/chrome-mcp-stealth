// Spike #1132: does a small patch to the pinned Playwright make chrome-mcp
// attach only to the tabs it opened?
//
// Everything runs against one throwaway headless browser that this script
// starts on its own port and temporary profile, and stops at the end. It never
// connects to the Chrome on 9222 or the server on 3140. Pages are served on
// 127.0.0.1, and the browser resolves only names under .test, to 127.0.0.1.
//
//   node spike/prove-own-tabs.mjs
//
// A "foreign" tab is one this script opens with a plain CDP call on its own
// connection, never through the server. The script's own CDP connection only
// reads the target list and opens tabs: it attaches to nothing, except the one
// positive control tab in step 9.
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium } from "playwright-core";
import { BROWSER, stopChild, removeQuietly, pause, waitFor } from "../test/fixtures/browser.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  const shown = detail === undefined ? "" : ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${shown}`);
}

// ------------------------------------------------------------ the local site
const BIG = Buffer.alloc(1_140_000, 97); // 1.14 MB, the size #1109's fetch test used
const go = new Set();
const doc = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
let PORT;
const site = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const tag = url.searchParams.get("tag") || "";
  const send = (type, body) => { res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
  const html = (body) => send("text/html", body);
  switch (url.pathname) {
    case "/owned": return html(doc("owned", `
      <input id="name"> <button id="go">Go</button> <textarea id="ta"></textarea>
      <a id="pop1" target="_blank" href="http://popa.test:${PORT}/popup?tag=link">link popup</a>
      <a id="pop2" target="_blank" rel="noopener" href="http://popb.test:${PORT}/popup?tag=noopener">noopener popup</a>
      <button id="pop3" onclick="window.open('http://popc.test:${PORT}/popup?tag=open')">window.open</button>
      <iframe id="xf" src="http://frame.test:${PORT}/frame" width="300" height="80"></iframe>
      <p>owned page text</p>
      <script>
        window.__log = [];
        addEventListener("message", (e) => __log.push("frame:" + e.data));
        for (const t of ["keydown", "click"]) addEventListener(t, (e) => __log.push(t + ":" + (e.isTrusted ? "trusted" : "untrusted") + ":" + (e.target.id || e.target.tagName)), true);
      </script>`));
    case "/frame": return html(doc("frame", `<button id="fbtn" onclick="parent.postMessage('clicked','*');this.textContent='done'">Frame button</button>`));
    case "/popup": return html(doc(`popup-${tag}`, `popup ${tag}`));
    case "/foreign": return html(doc("loading", `<p>foreign ${tag}</p><script>
      document.title = "ran:${tag}";
      (async () => {
        for (;;) { const r = await fetch("/go?tag=${tag}", { cache: "no-store" }); if ((await r.text()) === "go") break; await new Promise((f) => setTimeout(f, 250)); }
        let n = 0;
        for (let i = 0; i < 40; i++) { const r = await fetch("/big?i=" + i + "&tag=${tag}", { cache: "no-store" }); n += (await r.arrayBuffer()).byteLength; }
        document.title = "fetched:" + n + ":${tag}";
      })();</script>`));
    case "/go": return send("text/plain", go.has(tag) ? "go" : "wait");
    case "/big": return send("application/octet-stream", BIG);
    case "/swpage": return html(doc("sw-loading", `<script>
      (async () => {
        await navigator.serviceWorker.register("/sw.js");
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) await new Promise((f) => navigator.serviceWorker.addEventListener("controllerchange", f, { once: true }));
        const viaSw = await (await fetch("/sw-check")).text();
        const shared = new SharedWorker("/shw.js");
        const pong = await new Promise((f) => { shared.port.onmessage = (e) => f(e.data); shared.port.start(); shared.port.postMessage("ping"); });
        const dedicated = await new Promise((f) => { const w = new Worker("/dw.js"); w.onmessage = (e) => f(e.data); w.postMessage("ping"); });
        document.title = "sw:" + viaSw + " shared:" + pong + " worker:" + dedicated;
      })().catch((e) => { document.title = "sw-error:" + e.message; });</script>`));
    case "/sw.js": return send("text/javascript", `self.addEventListener("install", () => self.skipWaiting());
      self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
      self.addEventListener("fetch", (e) => { if (new URL(e.request.url).pathname === "/sw-check") e.respondWith(new Response("from-sw")); });`);
    case "/shw.js": return send("text/javascript", `onconnect = (e) => { const p = e.ports[0]; p.onmessage = () => p.postMessage("pong"); };`);
    case "/dw.js": return send("text/javascript", `onmessage = () => postMessage("pong");`);
    default: return html(doc("plain", "plain"));
  }
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
PORT = site.address().port;
const at = (host, path) => `http://${host}:${PORT}${path}`;

// ------------------------------------------------------------ the browser
if (!BROWSER) { console.log("no headless browser installed"); process.exit(2); }
const profile = mkdtempSync(join(tmpdir(), "spike1132-profile-"));
const rules = "MAP *.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1";
const chrome = spawn(BROWSER.bin, [...BROWSER.args, "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--site-per-process", "--disable-features=SpareRendererForSitePerProcess",
  "--no-first-run", "--no-default-browser-check", `--host-resolver-rules=${rules}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const browserWs = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("headless browser did not start")), 60000);
  chrome.stderr.on("data", (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
  chrome.once("exit", (code) => { clearTimeout(timer); reject(new Error(`headless browser exited ${code}`)); });
});
const endpoint = `http://127.0.0.1:${new URL(browserWs).port}`;
if (/:(9222|3140)$/.test(endpoint)) throw new Error(`refusing to run against ${endpoint}`);
console.log(`throwaway browser ${BROWSER.bin.split("/").slice(-3).join("/")} at ${endpoint}, pid ${chrome.pid}`);

// A plain CDP connection of the script's own. It reads the target list and
// opens foreign tabs. Target.getTargets and Target.createTarget attach nothing.
async function rawCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("raw CDP connect failed")); });
  let next = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, close: () => ws.close() };
}
const observer = await rawCdp(browserWs);
const targets = async () => (await observer.send("Target.getTargets")).targetInfos;
const openForeign = async (host, tag) => (await observer.send("Target.createTarget", { url: at(host, `/foreign?tag=${tag}`) })).targetId;
const titleOf = async (targetId) => (await targets()).find((t) => t.targetId === targetId)?.title ?? "(gone)";
const attachedOf = async (targetId) => (await targets()).find((t) => t.targetId === targetId)?.attached;

// Renderer memory. Each test tab is on a site of its own, so with
// --site-per-process it gets a renderer of its own: the one renderer that
// appears while the tab loads (the spare renderer is off, so no other does). Memory is macOS's footprint as top reports it
// (compressed pages included), the measure #1109's fetch test used.
function rendererPids() {
  const pids = new Set();
  for (const line of execFileSync("ps", ["-axo", "pid=,ppid=,command="]).toString().split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m && Number(m[2]) === chrome.pid && m[3].includes("--type=renderer")) pids.add(Number(m[1]));
  }
  return pids;
}
function footprintMB(pid) {
  const line = execFileSync("top", ["-l", "1", "-stats", "pid,mem", "-pid", String(pid)]).toString().trim().split("\n").pop();
  const m = line.trim().match(/^(\d+)\s+([\d.]+)([KMG])/);
  if (!m || Number(m[1]) !== pid) return null;
  return Math.round(Number(m[2]) * ({ K: 1 / 1024, M: 1, G: 1024 })[m[3]]);
}
const rendererOf = new Map(); // target id -> its renderer's pid
async function openForeignMapped(host, tag) {
  const before = rendererPids();
  const id = await openForeign(host, tag);
  await waitFor(async () => (await titleOf(id)) === `ran:${tag}`, { timeout: 10000, what: `the ${tag} tab's script` });
  const fresh = [...rendererPids()].filter((pid) => !before.has(pid));
  if (fresh.length !== 1) throw new Error(`expected one new renderer for ${tag}, got ${fresh.length}`);
  rendererOf.set(id, fresh[0]);
  return id;
}
async function fetchTest(targetId, tag) {
  const pid = rendererOf.get(targetId);
  await pause(1500);
  const before = footprintMB(pid);
  go.add(tag);
  await waitFor(async () => (await titleOf(targetId)).startsWith("fetched:"), { timeout: 90000, interval: 250, what: `the fetch in ${tag}` });
  await pause(3000);
  const after = footprintMB(pid);
  return { pid, beforeMB: before, afterMB: after, grewMB: after - before, title: await titleOf(targetId) };
}

let server = null;
let serverLog = "";
const stateDir = mkdtempSync(join(tmpdir(), "spike1132-state-"));
const sessions = [];
try {
  // 1. A foreign tab fetched with no client at all: the baseline growth.
  const ctrl = await openForeignMapped("fctrl.test", "ctrl");
  const growthNone = await fetchTest(ctrl, "ctrl");
  check("1. baseline: a tab with no client attached, 40 x 1.14 MB fetched", true, growthNone);

  // 2. A foreign tab open before the server connects.
  const before = await openForeignMapped("fbefore.test", "before");

  // 3. The patched server, as launchd runs it, on a free port.
  const port = 33000 + Math.floor(Math.random() * 500);
  server = spawn(process.execPath, [join(ROOT, "index.js"), "--http", String(port)],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, CDP_ENDPOINT: endpoint, CHROME_MCP_STATE_DIR: stateDir } });
  server.stderr.on("data", (d) => { serverLog += d; });
  await waitFor(() => serverLog.includes("serving every session"), { timeout: 30000, what: "the server to start" });
  async function mcpSession(name) {
    const client = new Client({ name, version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport);
    const call = async (tool, args = {}) => client.callTool({ name: tool, arguments: args });
    const text = async (tool, args) => (await call(tool, args)).content.map((c) => c.text ?? "").join("\n");
    const session = { call, text, close: async () => { await transport.terminateSession().catch(() => {}); await client.close().catch(() => {}); } };
    sessions.push(session);
    return session;
  }
  const a = await mcpSession("spike-a");
  const navigated = await a.text("chrome_navigate", { url: at("owned.test", "/owned") });
  check("3. the server connects and opens its own tab", /owned\.test/.test(navigated), navigated.split("\n")[0]);

  // 4. A foreign tab opened right after the server connected: the case most likely to hang.
  const t0 = Date.now();
  const after = await openForeignMapped("fafter.test", "after");
  check("4. a foreign tab opened after the server connected loads and runs its script", true, `${Date.now() - t0} ms from the open to "ran:after"`);

  // 5. The server's own tab works as before.
  const evaluate = async (expression) => a.text("chrome_evaluate", { expression });
  check("5a. the page with a cross-site frame reached load", /complete/.test(await evaluate("document.readyState")));
  await a.text("chrome_type", { selector: "#name", text: "hello" });
  check("5b. fast type into a selector", /hello/.test(await evaluate("document.querySelector('#name').value")));
  await a.text("chrome_click", { selector: "#go" });
  check("5c. fast click, a trusted event", /click:trusted:go/.test(await evaluate("JSON.stringify(window.__log)")));
  const frameClick = await a.text("chrome_click", { selector: "#xf >> internal:control=enter-frame >> #fbtn" });
  await pause(300);
  check("5d. a click inside the cross-site frame", /frame:clicked/.test(await evaluate("JSON.stringify(window.__log)")), frameClick.split("\n")[0]);
  await a.text("chrome_set_mode", { mode: "stealth" });
  await a.text("chrome_type", { selector: "#ta", text: "Hi there" });
  const taValue = await evaluate("document.querySelector('#ta').value");
  const keys = JSON.parse(JSON.parse(await evaluate("JSON.stringify(window.__log.filter((x) => x.startsWith('keydown')))")));
  check("5e. stealth type, every keydown trusted", /Hi there/.test(taValue) && keys.length >= 8 && keys.every((k) => k.includes(":trusted:")), { value: taValue, keydowns: keys.length });
  const shot = await a.call("chrome_screenshot");
  check("5f. screenshot", shot.content.some((c) => c.type === "image" && c.data?.length > 1000), shot.content.map((c) => c.type));
  const snap = await a.text("chrome_snapshot");
  check("5g. snapshot lists the page's controls", /button "Go"/.test(snap) && /noopener popup/.test(snap), snap.split("\n").length + " lines");
  check("5h. scroll", !/Error/.test(await a.text("chrome_scroll", { direction: "down", amount: 200 })));
  await a.text("chrome_set_mode", { mode: "fast" });
  for (const selector of ["#pop1", "#pop2", "#pop3"]) await a.text("chrome_click", { selector });
  const popupsSeen = await waitFor(async () => {
    const list = await a.text("chrome_tabs", { action: "list" });
    return ["tag=link", "tag=noopener", "tag=open"].every((t) => list.includes(t)) && list;
  }, { timeout: 10000, what: "three popups in the tab list" }).catch(() => null);
  check("5i. three popups (link, noopener link, window.open) are in the server's tab list", !!popupsSeen, popupsSeen);
  if (popupsSeen) {
    const line = popupsSeen.split("\n").find((l) => l.includes("tag=noopener"));
    await a.text("chrome_tabs", { action: "select", index: Number(line.match(/\[(\d+)\]/)[1]) });
    check("5j. the noopener popup can be selected and read", /popup-noopener/.test(await a.text("chrome_page_info")));
  }
  await a.text("chrome_tabs", { action: "new", url: `http://127.0.0.1:${PORT}/swpage` });
  const swTitle = await waitFor(async () => { const info = await a.text("chrome_page_info"); const m = info.match(/Title: (sw[^\n]*)/); return m && !/loading/.test(m[1]) && m[1]; }, { timeout: 15000, what: "the service worker page" }).catch(() => "(timed out)");
  check("5k. in an owned tab a service worker, a shared worker and a dedicated worker all run", /sw:from-sw shared:pong worker:pong/.test(swTitle), swTitle);

  // 6. Own tabs and foreign tabs opened at the same moment, in a second session.
  const b = await mcpSession("spike-b");
  const conc = [];
  for (let round = 0; round < 4; round++) {
    const foreign = [];
    const opened = b.text("chrome_tabs", { action: "new", url: at("owned.test", `/popup?tag=own-${round}`) });
    for (const delay of [0, 2, 5, 10, 20]) {
      await pause(delay);
      foreign.push(openForeign(`fconc${round}x${delay}.test`, `conc-${round}-${delay}`));
    }
    await opened;
    conc.push(...(await Promise.all(foreign)));
  }
  const heldIds = [...serverLog.matchAll(/spike: held page (\w+)/g)].map((m) => m[1]);
  const letGoIds = new Set([...serverLog.matchAll(/spike: let go of page (\w+)/g)].map((m) => m[1]));
  const heldForeign = heldIds.filter((id) => letGoIds.has(id));
  check("6a. foreign tabs opened while the server opened its own were held, then let go", heldForeign.length > 0, `${heldForeign.length} foreign tabs held then let go, ${heldIds.length - heldForeign.length} own tabs held then admitted, of ${conc.length} foreign tabs opened in the race`);
  const concTitles = await Promise.all(conc.map(async (id) => waitFor(async () => { const t = await titleOf(id); return t.startsWith("ran:") && t; }, { timeout: 10000, what: `foreign ${id}` }).catch(() => "(no script)")));
  check("6b. every one of them loaded and ran its script", concTitles.every((t) => t.startsWith("ran:")), `${concTitles.filter((t) => t.startsWith("ran:")).length} of ${conc.length}`);
  const bList = await b.text("chrome_tabs", { action: "list" });
  check("6c. the second session's own tabs are all in the server's list", [0, 1, 2, 3].every((r) => bList.includes(`tag=own-${r}`)), bList);

  // 7. Chrome's own target list.
  const all = await targets();
  const foreignIds = new Set([ctrl, before, after, ...conc]);
  const foreign = all.filter((t) => foreignIds.has(t.targetId));
  const ownPages = all.filter((t) => t.type === "page" && !foreignIds.has(t.targetId) && /owned\.test|pop[abc]\.test|127\.0\.0\.1/.test(t.url));
  const table = all.map((t) => `${t.type}${t.subtype ? "/" + t.subtype : ""} ${t.url.replace(/^http:\/\//, "").replace(`:${PORT}`, "")} attached=${t.attached}`);
  writeFileSync(join(ROOT, "spike", "targets-filtered.txt"), `${table.join("\n")}\n`);
  check("7a. every foreign tab shows attached: false", foreign.length === foreignIds.size && foreign.every((t) => t.attached === false), foreign.filter((t) => t.attached).map((t) => t.url));
  check("7b. every owned tab and popup shows attached: true", ownPages.length >= 9 && ownPages.every((t) => t.attached === true), `${ownPages.filter((t) => t.attached).length} of ${ownPages.length}`);
  check("7c. the service worker and the shared worker show attached: false", all.filter((t) => /service_worker|shared_worker/.test(t.type)).every((t) => t.attached === false), all.filter((t) => /worker/.test(t.type)).map((t) => `${t.type}=${t.attached}`));
  check("7d. the cross-site frame inside the owned tab is attached", all.some((t) => t.type === "iframe" && t.url.includes("frame.test") && t.attached), all.filter((t) => t.type === "iframe").map((t) => `${t.url}=${t.attached}`));
  const aList = await a.text("chrome_tabs", { action: "list" });
  check("7e. no foreign tab is in the server's tab list", !/fctrl|fbefore|fafter|fconc/.test(aList + bList), aList);

  // 8. The fetch test on a foreign tab while the patched server is connected.
  const growthPatched = await fetchTest(after, "after");
  check("8a. a foreign tab opened after the server connected, while it is connected, 40 x 1.14 MB fetched", true, growthPatched);
  const growthPatched2 = await fetchTest(before, "before");
  check("8b. a foreign tab open before the server connected, while it is connected, same fetch", true, growthPatched2);

  // 9. Positive control: a client attached with Network.enable and no limits, as stock Playwright sends it.
  const pos = await openForeignMapped("fpos.test", "pos");
  const { sessionId } = await observer.send("Target.attachToTarget", { targetId: pos, flatten: true });
  await observer.send("Network.enable", {}, sessionId);
  const growthUncapped = await fetchTest(pos, "pos");
  await observer.send("Target.detachFromTarget", { sessionId });
  check("9. positive control: one client with uncapped Network.enable, same fetch", true, growthUncapped);
  check("9b. the patched server added no buffer to the foreign tabs (no more than 20 MB over no client, and at least 30 MB under the control)",
    Math.max(growthPatched.grewMB, growthPatched2.grewMB) <= growthNone.grewMB + 20 && growthUncapped.grewMB - Math.max(growthPatched.grewMB, growthPatched2.grewMB) >= 30,
    { none: growthNone.grewMB, patchedAfter: growthPatched.grewMB, patchedBefore: growthPatched2.grewMB, uncapped: growthUncapped.grewMB });

  // 10. The sessions end, and the server closes their tabs.
  for (const s of sessions.splice(0)) await s.close();
  await pause(1500);
  const left = (await targets()).filter((t) => t.type === "page" && /owned\.test|pop[abc]\.test|127\.0\.0\.1/.test(t.url));
  check("10. ending the sessions closed every owned tab and popup", left.length === 0, left.map((t) => t.url));
  await stopChild(server);
  server = null;

  // 11. Control: stock Playwright (no own-tabs header) on the same browser attaches to every foreign tab.
  const stock = await chromium.connectOverCDP(endpoint);
  const stockTable = (await targets()).filter((t) => foreignIds.has(t.targetId));
  writeFileSync(join(ROOT, "spike", "targets-stock.txt"), `${(await targets()).map((t) => `${t.type} ${t.url.replace(/^http:\/\//, "").replace(`:${PORT}`, "")} attached=${t.attached}`).join("\n")}\n`);
  check("11. control: stock connectOverCDP attaches every foreign tab", stockTable.every((t) => t.attached === true), `${stockTable.filter((t) => t.attached).length} of ${stockTable.length} attached`);
  await stock.close();
} catch (error) {
  check("the run", false, error.stack);
} finally {
  for (const s of sessions) await s.close();
  if (server) await stopChild(server);
  observer.close();
  await stopChild(chrome);
  removeQuietly(profile);
  removeQuietly(stateDir);
  site.closeAllConnections();
  site.close();
  writeFileSync(join(ROOT, "spike", "server-log.txt"), serverLog.replace(/\/(Users|var|private)\/[^\s)]+/g, "<path>"));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  process.exitCode = failed.length ? 1 : 0;
}
