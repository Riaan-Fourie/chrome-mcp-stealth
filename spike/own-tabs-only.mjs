// Spike #1109 round 2: the smallest client that attaches ONLY to tabs it opened.
// Throwaway prototype, not wired into index.js.
//
// Puppeteer's connect() takes a targetFilter. Puppeteer attaches to "tab"
// targets at browser level, asks the filter, and detaches from any tab the
// filter refuses before it ever attaches to that tab's page. So a refused tab
// never gets this client's Page/Runtime/Network domains, and never counts as
// "DevTools open" (Chrome only sets that for page-type agent hosts).
//
// Ownership: a tab is ours if we created it (its page target id is the one
// Target.createTarget returned), or if a tab we own opened it (popups,
// target=_blank). See the comment on targetFilter for why not a URL marker.
//
// puppeteer-core is NOT a dependency of this repo. The spike imports an
// existing copy by path (PUPPETEER_CORE env var) so nothing is installed.
import { randomUUID } from "node:crypto";

const PPTR = process.env.PUPPETEER_CORE;
if (!PPTR) throw new Error("Set PUPPETEER_CORE to a puppeteer-core lib/esm or package entry path");
const puppeteer = (await import(PPTR)).default;

export async function connectOwnTabs({ browserURL = "http://127.0.0.1:9222" } = {}) {
  const nonce = `own-${randomUUID()}`;
  const owned = new Set(); // target ids (tab and page level)
  const ownedPopups = []; // target ids adopted through an opener

  // Tested 2 Dec: a new tab's "tab" target reports url "" when Puppeteer is
  // asked about it, so a URL marker cannot identify it. Instead: let a brand-new
  // tab target through at tab level (a tab-level session enables no domains and
  // is not a page agent host), and decide at page level by the page target id
  // that Target.createTarget returned, or by the opener for popups.
  const targetFilter = (target) => {
    const id = target._targetId;
    const type = target.type();
    const info = target._getTargetInfo?.() || {};
    if (type === "browser") return true;
    if (owned.has(id)) return true;
    if (type === "tab") return info.url === "";
    if (info.openerId && owned.has(info.openerId)) { owned.add(id); ownedPopups.push(id); return true; }
    return false;
  };

  const browser = await puppeteer.connect({ browserURL, targetFilter, defaultViewport: null });

  async function openTab(url) {
    const cdp = await browser.target().createCDPSession();
    let targetId;
    try {
      ({ targetId } = await cdp.send("Target.createTarget", { url: "about:blank", background: true }));
      // Record ownership in the same microtask as the reply. Any await before
      // this line lets the page-level attach reach the filter first, and the
      // tab is refused for good (found in the first run: 12 of 12 refused).
      owned.add(targetId);
    } finally { await cdp.detach().catch(() => {}); }
    let target;
    try {
      target = await browser.waitForTarget((t) => t._targetId === targetId && t.type() === "page", { timeout: 10000 });
    } catch (e) {
      // The page was refused before createTarget returned (the race this
      // design must not lose). Close it so no tab is left behind.
      const c = await browser.target().createCDPSession();
      await c.send("Target.closeTarget", { targetId }).catch(() => {}); await c.detach().catch(() => {});
      throw new Error(`own tab ${targetId} was never attached: ${e.message}`);
    }
    const page = await target.page();
    if (url) await page.goto(url, { waitUntil: "domcontentloaded" });
    return { page, targetId };
  }

  // Every tab this client owns, including popups its tabs opened.
  async function ownedPages() {
    const out = [];
    for (const t of browser.targets()) if (t.type() === "page" && owned.has(t._targetId)) out.push(t);
    return out;
  }

  async function closeAll() {
    for (const t of await ownedPages()) { const p = await t.page().catch(() => null); if (p && !p.isClosed()) await p.close().catch(() => {}); }
  }

  return { browser, openTab, ownedPages, closeAll, owned, ownedPopups, nonce };
}
