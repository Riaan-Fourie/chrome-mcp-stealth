// Spike #1109 round 2 proofs. Opens only its own test tabs on public pages
// (example.com/.org/.net, no login), and closes every one of them.
// Other tabs: read-only (target list, process ids). Prints hosts, never content.
import { execSync } from "node:child_process";
import { connectOwnTabs } from "./own-tabs-only.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const BP = execSync("lsof -nP -iTCP:9222 -sTCP:LISTEN -t").toString().trim().split("\n")[0];
const memMB = (pid) => { const o = execSync(`top -l 1 -stats pid,mem -pid ${pid} | tail -1`).toString().trim().split(/\s+/)[1] || "0"; const n = parseFloat(o); return Math.round(o.endsWith("G") ? n * 1024 : o.endsWith("K") ? n / 1024 : n); };
const otherClients = () => execSync(`lsof -nP -iTCP:9222 -sTCP:ESTABLISHED | awk 'NR>1 && $1!="Google" && $2!=${process.pid} {print $2}' | sort -u | tr '\\n' ' '`).toString().trim();

// raw CDP connection for control tabs and measurements
const ver = await (await fetch("http://127.0.0.1:9222/json/version")).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl); let id = 0; const pending = new Map(); const events = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result); } else events.push(d); };
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
const rawTabs = [];
async function rawTab(url) { const { targetId } = await send("Target.createTarget", { url, background: true }); rawTabs.push(targetId); await sleep(3000); const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }); return { targetId, sessionId }; }
const rawEval = async (sid, expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sid)).result?.value;
async function pidOf(targetId) {
  events.length = 0;
  await send("Tracing.start", { categories: "devtools.timeline,disabled-by-default-devtools.timeline,loading,blink", transferMode: "ReportEvents" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Runtime.evaluate", { expression: "document.body.style.outline='1px solid red';void document.body.offsetHeight;1" }, sessionId).catch(() => {});
  await send("Target.detachFromTarget", { sessionId });
  await sleep(1500);
  const done = new Promise((r) => { const t = setInterval(() => { if (events.some((e) => e.method === "Tracing.tracingComplete")) { clearInterval(t); r(); } }, 50); });
  await send("Tracing.end"); await done;
  const pids = new Set();
  for (const e of events.filter((e) => e.method === "Tracing.dataCollected")) for (const ev of e.params.value) { const a = ev.args || {}; if ([a.data?.frame, a.beginData?.frame, a.frame].includes(targetId)) pids.add(String(ev.pid)); }
  return [...pids][0];
}
const LOOP = `(async()=>{let n=0;for(let i=0;i<40;i++){const r=await fetch('https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.js?x='+i,{cache:'no-store'});n+=(await r.text()).length;}return n;})()`;

let proto;
try {
  // ---------- E1: per-client buffer on a tab the prototype does not own ----------
  log("E1 other CDP clients:", otherClients());
  const Y2 = await rawTab("https://example.net/"); Y2.pid = await pidOf(Y2.targetId);
  log("E1 control tab Y2 (prototype NOT connected) pid", Y2.pid, "MEM", memMB(Y2.pid));
  await rawEval(Y2.sessionId, LOOP); await send("HeapProfiler.collectGarbage", {}, Y2.sessionId); await sleep(4000);
  log("E1 Y2 after 46 MB fetch + GC, prototype not connected: MEM", memMB(Y2.pid));

  proto = await connectOwnTabs();
  // E0: the ownership race. Open tabs one by one and six at once; every one must be attached.
  let ok = 0, fail = 0;
  for (let i = 0; i < 6; i++) { try { await proto.openTab(); ok++; } catch { fail++; } }
  const par = await Promise.allSettled(Array.from({ length: 6 }, () => proto.openTab()));
  ok += par.filter((x) => x.status === "fulfilled").length; fail += par.filter((x) => x.status === "rejected").length;
  log("E0 ownership race: attached", ok, "of 12 own tabs, failed", fail, "| pages prototype holds:", (await proto.browser.pages()).length);
  await proto.closeAll(); await sleep(1000);
  const X = await proto.openTab("https://example.com/"); X.pid = await pidOf(X.targetId);
  const Y1 = await rawTab("https://example.org/"); Y1.pid = await pidOf(Y1.targetId);
  const protoPages = (await proto.browser.pages()).map((p) => new URL(p.url()).host);
  log("E1 prototype connected. Pages it attached to:", JSON.stringify(protoPages), "| targets it can see:", proto.browser.targets().filter((t) => t.type() === "page").length);
  log("E1 X (owned) pid", X.pid, "MEM", memMB(X.pid), "| Y1 (not owned) pid", Y1.pid, "MEM", memMB(Y1.pid), "| other clients:", otherClients());
  await X.page.evaluate(LOOP); await rawEval(Y1.sessionId, LOOP);
  const xs = await X.page.createCDPSession(); await xs.send("HeapProfiler.collectGarbage"); await xs.detach();
  await send("HeapProfiler.collectGarbage", {}, Y1.sessionId); await sleep(4000);
  log("E1 after 46 MB fetch + GC: X (owned) MEM", memMB(X.pid), "| Y1 (not owned, prototype connected) MEM", memMB(Y1.pid), "| Y2 control MEM", memMB(Y2.pid));
  const ti = (await send("Target.getTargets")).targetInfos;
  log("E1 Target.getTargets attached flag: Y1", ti.find((t) => t.targetId === Y1.targetId)?.attached, "(other live clients attach every tab)");

  // ---------- E2: popups are adopted ----------
  await X.page.evaluate(() => { const a = document.createElement("a"); a.id = "pop"; a.href = "https://example.net/?popup"; a.target = "_blank"; a.textContent = "pop"; document.body.appendChild(a); });
  await X.page.click("#pop"); await sleep(3000);
  const ownedHosts = (await proto.ownedPages()).map((t) => new URL(t.url()).host + new URL(t.url()).search);
  log("E2 after a target=_blank click in X, prototype owns:", JSON.stringify(ownedHosts), "popups adopted:", proto.ownedPopups.length);

  // ---------- E3: stealth-critical pieces on X ----------
  const p = X.page;
  await p.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<textarea id="ta"></textarea><div id="ce" contenteditable="true" role="textbox"></div><button id="cancel">Cancel</button><button id="send">Send</button>');
    window.__ev = []; for (const t of ["mousemove", "mousedown", "mouseup", "click", "keydown", "paste"]) document.addEventListener(t, (e) => window.__ev.push({ t, trusted: e.isTrusted, shift: !!e.shiftKey, key: e.key || "" }), true);
  });
  const r = {};
  r.webdriverBefore = await p.evaluate(() => navigator.webdriver);
  // humanised mouse: bezier path of page.mouse.move steps, then click
  const box = await (await p.$("#send")).boundingBox();
  const cub = (t, a, b, c, d) => { const u = 1 - t; return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d; };
  for (let i = 0; i <= 25; i++) { const t = i / 25; await p.mouse.move(cub(t, 10, 60, box.x - 40, box.x + box.width / 2), cub(t, 10, 120, box.y - 30, box.y + box.height / 2)); await sleep(6); }
  await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  // humanised keys: per char, Shift+Enter for a line break
  await p.focus("#ta");
  for (const ch of "Hi there") { await p.keyboard.type(ch, { delay: 0 }); await sleep(40); }
  await p.keyboard.down("Shift"); await p.keyboard.press("Enter", { delay: 20 }); await p.keyboard.up("Shift");
  await p.keyboard.type("line2");
  r.textarea = await p.$eval("#ta", (e) => JSON.stringify(e.value));
  // emoji: whole string, and per UTF-16 unit the way humanType walks text[i]
  await p.$eval("#ta", (e) => (e.value = "")); await p.focus("#ta");
  await p.keyboard.type("ok \u{1F44D}"); r.emojiWhole = await p.$eval("#ta", (e) => JSON.stringify(e.value));
  await p.$eval("#ta", (e) => (e.value = "")); const s = "\u{1F44D}"; for (let i = 0; i < s.length; i++) await p.keyboard.type(s[i]); r.emojiPerUnit = await p.$eval("#ta", (e) => JSON.stringify(e.value));
  // fast-mode fill
  await p.locator("#ta").fill("filled"); r.fill = await p.$eval("#ta", (e) => e.value);
  // selectors: Playwright-only pseudo classes vs Puppeteer's own
  try { await p.$('button:has-text("Send")'); r.hasText = "accepted"; } catch (e) { r.hasText = "rejected: " + e.message.split("\n")[0].slice(0, 80); }
  r.pText = await p.$("::-p-text(Send)").then((h) => (h ? "found" : "not found"));
  r.pAria = await p.$("::-p-aria([name='Send'][role='button'])").then((h) => (h ? "found" : "not found"));
  // anti-detection patch body (same evaluate as applyStealthPatches)
  await p.evaluate(() => { Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true }); if (!window.chrome) window.chrome = {}; });
  r.webdriverAfter = String(await p.evaluate(() => navigator.webdriver));
  r.evaluateOnNewDocument = typeof p.evaluateOnNewDocument;
  // Lexical-style synthetic paste
  r.paste = await p.evaluate(() => { const ce = document.getElementById("ce"); const dt = new DataTransfer(); dt.setData("text/plain", "para1\n\npara2"); return ce.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); });
  // accessibility tree (chrome_snapshot)
  const ax = await p.accessibility.snapshot(); r.axRoles = ax ? (ax.children || []).length : "null";
  const ev = await p.evaluate(() => window.__ev);
  const count = (t) => ev.filter((e) => e.t === t).length, trusted = (t) => ev.filter((e) => e.t === t && e.trusted).length;
  r.events = Object.fromEntries(["mousemove", "mousedown", "mouseup", "click", "keydown", "paste"].map((t) => [t, `${trusted(t)}/${count(t)} trusted`]));
  r.shiftEnter = ev.some((e) => e.t === "keydown" && e.key === "Enter" && e.shift);
  log("E3 stealth checks:", JSON.stringify(r));

  // ---------- E4: close-all closes the owned tab and its popup ----------
  await proto.closeAll(); await sleep(1500);
  const left = (await (await fetch("http://127.0.0.1:9222/json/list")).json()).filter((t) => t.url.includes("example.")).map((t) => new URL(t.url).host);
  log("E4 after closeAll, example.* tabs left (should be only the raw control tabs):", JSON.stringify(left));
} finally {
  if (proto) { await proto.closeAll().catch(() => {}); proto.browser.disconnect(); }
  for (const t of rawTabs) await send("Target.closeTarget", { targetId: t }).catch(() => {});
  ws.close();
}
