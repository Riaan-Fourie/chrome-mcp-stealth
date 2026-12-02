// Spike #1109: can the own-tabs client cap its OWN buffer on tabs it drives?
// Re-sends Network.enable with limits on Puppeteer's own page session. Test tabs only.
import { execSync } from "node:child_process";
import { connectOwnTabs } from "./own-tabs-only.mjs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BP = execSync("lsof -nP -iTCP:9222 -sTCP:LISTEN -t").toString().trim().split("\n")[0];
const renderers = () => new Set(execSync(`ps -axo pid,ppid,command | awk '$2==${BP} && /--type=renderer/ {print $1}'`).toString().trim().split("\n"));
const memMB = (pid) => { const o = execSync(`top -l 1 -stats pid,mem -pid ${pid} | tail -1`).toString().trim().split(/\s+/)[1] || "0"; const n = parseFloat(o); return Math.round(o.endsWith("G") ? n * 1024 : o.endsWith("K") ? n / 1024 : n); };
const LOOP = `(async()=>{let n=0;for(let i=0;i<40;i++){const r=await fetch('https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.js?x='+i,{cache:'no-store'});n+=(await r.text()).length;}return n;})()`;
const proto = await connectOwnTabs();
try {
  const res = {};
  for (const [name, url, capped] of [["default", "https://example.com/", false], ["capped", "https://example.org/", true]]) {
    const { page } = await proto.openTab(url); await sleep(2000);
    const snap0 = Object.fromEntries([...renderers()].map((p) => [p, memMB(p)]));
    if (capped) await page._client().send("Network.enable", { maxTotalBufferSize: 1000000, maxResourceBufferSize: 100000 });
    await page.evaluate(LOOP);
    const c = await page.createCDPSession(); await c.send("HeapProfiler.collectGarbage"); await c.detach(); await sleep(4000);
    // the renderer that grew during this tab's fetch is this tab's
    res[name] = Object.entries(snap0).map(([p, m]) => [p, m, memMB(p)]).filter(([, a, b]) => b - a > 50).map(([p, a, b]) => `${p}: ${a} -> ${b} MB`).join(" ; ");
  }
  console.log(JSON.stringify(res));
} finally { await proto.closeAll(); await proto.browser.disconnect(); }
