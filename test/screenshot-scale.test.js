// What size chrome_screenshot returns (Jarvis #1381), in the test process.
//
// The server's own functions run here, one session over an in-memory MCP
// transport, against a throwaway headless browser (test/fixtures/browser.js),
// never the Chrome on 9222. The browser has page ratio 2 and an 800x600 window
// ("R2"), or ratio 1 ("R1"). Each image's size is read from its PNG header and
// compared with the numbers the page reports to the test, so a wrong divisor
// cannot pass.
//
// The pages come from a small local site in this file, on a .test name the
// browser resolves to 127.0.0.1.
//
// A note on scrollbars. In headless Chrome with classic scrollbars, any capture
// with captureBeyondViewport (every full-page shot) hides the page's scrollbar
// until the next navigation, so the page is 15 CSS pixels wider afterwards.
// Playwright's own full-page shot does the same. So each size is read from the
// page right before the shot it is compared with, and a test that compares two
// shots checks that the page did not change between them.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BROWSER, startBrowser, waitFor, removeQuietly } from "./fixtures/browser.js";

const text = (result) => result.content.map((c) => c.text ?? "").join("\n");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The size in the PNG's IHDR chunk: width at byte 16, height at byte 20, big-endian.
function pngSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), "the data starts with the 8-byte PNG signature");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function near(actual, expected, tolerance, what) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: got ${actual}, expected ${expected} (within ${tolerance})`);
}

// The colour [r, g, b] of one pixel of an 8-bit RGB or RGBA PNG, so a test can
// see what a shot shows and not only how big it is.
function pixelAt(base64, x, y) {
  const png = Buffer.from(base64, "base64");
  const width = png.readUInt32BE(16);
  assert.equal(png[24], 8, "8 bits per channel");
  assert.equal(png[28], 0, "not interlaced");
  const channels = { 2: 3, 6: 4 }[png[25]];
  assert.ok(channels, `colour type ${png[25]} is RGB or RGBA`);
  const parts = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  let previous = Buffer.alloc(stride);
  for (let row = 0; row <= y; row++) {
    const start = row * (stride + 1);
    const filter = raw[start];
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride));
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? line[i - channels] : 0;
      const up = previous[i];
      const upLeft = i >= channels ? previous[i - channels] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [pl, pu, pul] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        add = pl <= pu && pl <= pul ? left : pu <= pul ? up : upLeft;
      }
      line[i] = (line[i] + add) & 255;
    }
    previous = line;
  }
  return [previous[x * channels], previous[x * channels + 1], previous[x * channels + 2]];
}

function colourNear(actual, expected, what) {
  assert.ok(actual.every((channel, i) => Math.abs(channel - expected[i]) <= 12), `${what}: got rgb(${actual}), expected about rgb(${expected})`);
}
const RED = [204, 51, 51], GREEN = [51, 204, 51], BLUE = [51, 51, 204], YELLOW = [204, 204, 51], BOX = [51, 102, 153];

// What a hostile page does to its own scripts (finding on #1381): it redefines
// what they read. The server must not take the clip from any of it. "size" says
// a ratio of 0.5 and a window of 1000x700 where the browser has 2 and 800x600
// (mild on purpose: the unfixed code then makes a small wrong image, not a huge
// capture request). "fonts" says the fonts never finish loading.
const LIES = {
  size: `lie(window, "devicePixelRatio", 0.5); lie(window, "innerWidth", 1000); lie(window, "innerHeight", 700);`,
  fonts: `lie(document, "fonts", { ready: new Promise(() => {}) });`,
};

// The pages. /fixed fits the window and never scrolls. /tall?h=N scrolls and is
// N CSS pixels high. /bands is 2400 high in four colour bands of 600.
// /liar?lie=size|fonts is /fixed, or /tall when it has h=N, with the lies above.
function startPages() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://pages.test");
    const height = Number(url.searchParams.get("h")) || 2400;
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    switch (url.pathname) {
      case "/fixed":
        return res.end(`<!doctype html><html style="overflow:hidden"><title>fixed</title><body style="margin:0">
          <div style="width:400px;height:300px;background:#369"></div></body></html>`);
      case "/bands":
        return res.end(`<!doctype html><title>bands</title><body style="margin:0">
          <div style="height:600px;background:#c33"></div><div style="height:600px;background:#3c3"></div>
          <div style="height:600px;background:#33c"></div><div style="height:600px;background:#cc3"></div></body>`);
      case "/liar": {
        const scrolls = url.searchParams.has("h");
        return res.end(`<!doctype html><html style="${scrolls ? "" : "overflow:hidden"}"><title>liar</title><body style="margin:0">
          <script>const lie = (target, name, value) => Object.defineProperty(target, name, { get: () => value, configurable: true });
          ${LIES[url.searchParams.get("lie")]}</script>
          <div style="height:${scrolls ? height : 300}px;background:#369"></div></body></html>`);
      }
      default:
        return res.end(`<!doctype html><title>tall-${height}</title><body style="margin:0">
          <div style="height:${height}px;background:linear-gradient(#369,#c63)"></div></body>`);
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    resolve({ url: (path) => `http://pages.test:${port}${path}`, stop: () => { server.closeAllConnections(); server.close(); } });
  }));
}

// A browser, a copy of the server module pointed at it, and sessions on it.
// The query string gives each rig its own copy of index.js, which reads
// CDP_ENDPOINT once when it is imported.
async function startRig(tag, browserOptions) {
  const pages = await startPages();
  const browser = await startBrowser(browserOptions);
  const stateDir = mkdtempSync(join(tmpdir(), "chrome-mcp-shot-state-"));
  process.env.CDP_ENDPOINT = browser.endpoint;
  process.env.CHROME_MCP_STATE_DIR = stateDir;
  for (const name of ["CHROME_MCP_TAB_IDLE_MS", "CHROME_MCP_BLANK_IDLE_MS", "CHROME_MCP_DISCONNECT_AFTER_MS"]) delete process.env[name];
  const server = await import(`../index.js?${tag}`);
  server.configureTeamsBlock(join(stateDir, "missing.json")); // the Teams block is off
  const sessions = [];

  async function connect() {
    const session = server.newSession();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.createMcpServer(session).connect(serverSide);
    const client = new Client({ name: "screenshot-scale-test", version: "0" });
    await client.connect(clientSide);
    const s = { session, client, call: (name, args = {}) => client.callTool({ name, arguments: args }) };
    s.navigate = async (path) => text(await s.call("chrome_navigate", { url: pages.url(path) }));
    // What the page reports about itself, read from the page, not the server.
    s.pageNumbers = () => session.page.evaluate(() => ({
      innerWidth: window.innerWidth, innerHeight: window.innerHeight, ratio: window.devicePixelRatio,
      scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight,
    }));
    // One chrome_screenshot call. It must return exactly one PNG image.
    s.shot = async (args = {}) => {
      const result = await s.call("chrome_screenshot", args);
      assert.ok(!result.isError, `chrome_screenshot ${JSON.stringify(args)} failed: ${text(result)}`);
      const images = result.content.filter((c) => c.type === "image");
      assert.equal(images.length, 1, "one image item");
      return { result, data: images[0].data, ...pngSize(images[0].data) };
    };
    sessions.push(s);
    return s;
  }

  // A session for one test, ended when the test is done.
  async function withSession(fn) {
    const s = await connect();
    try { return await fn(s); } finally { await server.endSession(s.session, "test"); }
  }

  async function stop() {
    try {
      for (const s of sessions) await s.client.close().catch(() => {});
      await server.disconnectFromChrome("the tests are done");
    } finally {
      await browser.stop();
      pages.stop();
      removeQuietly(stateDir);
    }
  }
  return { server, browser, pages, connect, withSession, stop };
}

// The server logs to stderr; the test output stays clean.
const quietError = console.error;
const hush = () => { console.error = () => {}; };
const unhush = () => { console.error = quietError; };

const SKIP = BROWSER ? false : "no headless browser installed";

describe("chrome_screenshot size at page ratio 2", { skip: SKIP, timeout: 240000 }, () => {
  let rig;
  before(async () => { hush(); rig = await startRig("r2", { deviceScaleFactor: 2, windowSize: [800, 600] }); }, { timeout: 90000 });
  after(async () => { try { await rig?.stop(); } finally { unhush(); } });

  for (const mode of ["fast", "stealth"]) {
    test(`criterion 1: the default shot is innerWidth by innerHeight (${mode} mode)`, () => rig.withSession(async (s) => {
      await s.navigate("/fixed");
      await s.call("chrome_set_mode", { mode });
      const page = await s.pageNumbers();
      assert.equal(page.ratio, 2, "this browser has page ratio 2");
      const { width, height } = await s.shot();
      near(width, page.innerWidth, 1, "image width");
      near(height, page.innerHeight, 1, "image height");
    }));
  }

  test("criterion 2: a default full-page shot is the page's CSS width and full CSS height", () => rig.withSession(async (s) => {
    await s.navigate("/tall?h=2400");
    const page = await s.pageNumbers(); // read right before the shot
    assert.equal(page.ratio, 2);
    assert.ok(page.scrollHeight > page.innerHeight * 3, "the page is much taller than the window");
    const { width, height } = await s.shot({ fullPage: true });
    near(width, page.scrollWidth, 2, "image width");
    near(height, page.scrollHeight, 2, "image height");
  }));

  test("criterion 4: detail high is twice innerWidth by twice innerHeight", () => rig.withSession(async (s) => {
    await s.navigate("/fixed");
    const page = await s.pageNumbers();
    assert.equal(page.ratio, 2);
    const { width, height } = await s.shot({ detail: "high" });
    near(width, 2 * page.innerWidth, 2, "image width");
    near(height, 2 * page.innerHeight, 2, "image height");
  }));

  test("criterion 5: detail high with fullPage covers the same area as the default, at twice the size", () => rig.withSession(async (s) => {
    await s.navigate("/tall?h=2400");
    // The first full-page shot hides the headless scrollbar (see the top of this
    // file). Take it first, so the two shots below see the same page.
    await s.shot({ fullPage: true });
    const before = await s.pageNumbers();
    const normal = await s.shot({ fullPage: true });
    const between = await s.pageNumbers();
    const high = await s.shot({ fullPage: true, detail: "high" });
    const after = await s.pageNumbers();
    assert.deepEqual([between, after], [before, before], "the page did not change between the two shots");
    near(high.width, 2 * normal.width, 2, "high width against twice the default width");
    near(high.height, 2 * normal.height, 2, "high height against twice the default height");
    near(normal.height, before.scrollHeight, 2, "the default shot is still the whole page");
  }));

  for (const detail of ["low", "HIGH", "", 1]) {
    test(`criterion 6: detail ${JSON.stringify(detail)} is an error that names detail and "high"`, () => rig.withSession(async (s) => {
      await s.navigate("/fixed");
      const result = await s.call("chrome_screenshot", { detail });
      assert.equal(result.isError, true, "the result is flagged as an error");
      assert.equal(result.content.filter((c) => c.type === "image").length, 0, "no image");
      assert.match(text(result), /detail/);
      assert.match(text(result), /"high"/);
    }));
  }

  // Run twice: with the session's tab tall and an unowned tab short, then the
  // other way round, so a capture of the wrong tab fails whichever way the
  // browser orders its pages.
  for (const [own, other] of [[3000, 1000], [1000, 3000]]) {
    test(`criterion 7: a full-page shot is of the session's tab (its page ${own} high, the unowned tab ${other})`, () => rig.withSession(async (s) => {
      const unowned = await rig.browser.openUnownedTab(rig.pages.url(`/tall?h=${other}`));
      try {
        await waitFor(async () => (await rig.browser.pages()).some((p) => p.id === unowned.id && p.title === `tall-${other}`), { what: "the unowned tab to load" });
        await s.navigate(`/tall?h=${own}`);
        const page = await s.pageNumbers();
        assert.equal(page.ratio, 2);
        assert.equal(page.scrollHeight, own, "the session's tab is on its own page");
        const normal = await s.shot({ fullPage: true });
        near(normal.height, own, 2, "default image height is the session's page");
        assert.ok(Math.abs(normal.height - other) > 500, "and not the other tab's page");
        const high = await s.shot({ fullPage: true, detail: "high" });
        near(high.height, 2 * own, 2, "high image height is the session's page");
        assert.ok(Math.abs(high.height - 2 * other) > 1000, "and not the other tab's page");
      } finally { await rig.browser.closeTab(unowned.id); }
    }));
  }

  test("criterion 8: a default call returns one image item, image/png, a base64 PNG", () => rig.withSession(async (s) => {
    await s.navigate("/fixed");
    const { result, data } = await s.shot();
    assert.equal(result.content.length, 1, "no other item");
    assert.equal(result.content[0].type, "image");
    assert.equal(result.content[0].mimeType, "image/png");
    assert.ok(Buffer.from(data, "base64").subarray(0, 8).equals(PNG_SIGNATURE));
  }));

  // Not numbered criteria: the clip is built by this server now, so a wrong
  // scroll offset, zoom or missing part of a tall page would show in what the
  // image holds, and not in its size.
  test("a scrolled page's shot shows the scrolled area, not the top", () => rig.withSession(async (s) => {
    await s.navigate("/bands");
    const top = await s.shot();
    colourNear(pixelAt(top.data, 10, 10), RED, "the top of the page, before the scroll");
    await s.session.page.evaluate(() => window.scrollTo(0, 600));
    const scrolled = await s.shot();
    assert.deepEqual([scrolled.width, scrolled.height], [top.width, top.height]);
    colourNear(pixelAt(scrolled.data, 10, 10), GREEN, "the top of the shot after scrolling 600");
    colourNear(pixelAt(scrolled.data, 10, scrolled.height - 10), GREEN, "the bottom of the shot after scrolling 600");
  }));

  for (const detail of [undefined, "high"]) {
    test(`a full-page shot holds the whole page, all four bands (${detail ? `detail ${detail}` : "default"})`, () => rig.withSession(async (s) => {
      await s.navigate("/bands");
      const shot = await s.shot(detail ? { fullPage: true, detail } : { fullPage: true });
      const at = (cssY) => pixelAt(shot.data, 10, Math.round(cssY / 2400 * shot.height));
      colourNear(at(300), RED, "first band");
      colourNear(at(900), GREEN, "second band");
      colourNear(at(1500), BLUE, "third band");
      colourNear(at(2100), YELLOW, "last band, below the window");
    }));
  }

  test("a pinch-zoomed page still gives innerWidth by innerHeight, and twice that with detail high", () => rig.withSession(async (s) => {
    await s.navigate("/fixed"); // a 400x300 blue box in the top-left corner of the page
    const page = await s.pageNumbers();
    const cdp = await s.session.page.context().newCDPSession(s.session.page);
    try {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
      const normal = await s.shot();
      near(normal.width, page.innerWidth, 1, "default width");
      near(normal.height, page.innerHeight, 1, "default height");
      // Zoomed in twice, the window shows only the box: the whole image is blue.
      colourNear(pixelAt(normal.data, normal.width - 10, normal.height - 10), BOX, "the far corner of the zoomed shot");
      const high = await s.shot({ detail: "high" });
      near(high.width, 2 * page.innerWidth, 2, "high width");
      near(high.height, 2 * page.innerHeight, 2, "high height");
    } finally {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 }).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  }));
});

// A page that redefines what its own scripts read (finding on #1381). It has its
// own browser, so a hang or slow capture in the other tests' browser cannot
// reach it, and its tall page is smaller (CI's Chrome stalled on repeated large
// full-page captures, see tracking/issue-1381/artifacts/fix-round-1.txt).
describe("chrome_screenshot with a page that lies about itself", { skip: SKIP, timeout: 240000 }, () => {
  const TALL = 1200;
  let rig;
  before(async () => { hush(); rig = await startRig("liar", { deviceScaleFactor: 2, windowSize: [800, 600] }); }, { timeout: 90000 });
  after(async () => { try { await rig?.stop(); } finally { unhush(); } });

  // The page's own scripts see the lies below. The shot must still be the size
  // the browser has: the ratio and the window size are read where the page's
  // scripts cannot reach (ADR 0006). Each test first checks that the page does
  // lie to its own scripts, so it cannot pass on a page that does not.
  for (const lie of ["size", "fonts"]) {
    const liar = (extra = "") => `/liar?lie=${lie}${extra}`;
    const checkTheLie = async (s) => {
      if (lie === "size") {
        const seen = await s.pageNumbers();
        assert.deepEqual([seen.ratio, seen.innerWidth, seen.innerHeight], [0.5, 1000, 700], "the page lies to its own scripts");
      } else {
        const state = await s.session.page.evaluate(() => new Promise((resolve) => {
          let value = "pending";
          document.fonts.ready.then(() => { value = "resolved"; });
          setTimeout(() => resolve(value), 300);
        }));
        assert.equal(state, "pending", "the page's fonts never finish loading, to its own scripts");
      }
    };

    test(`a page that lies about its ${lie} still gets a shot at the real size, and twice that with detail high`, () => rig.withSession(async (s) => {
      await s.navigate("/fixed");
      const real = await s.pageNumbers(); // the browser's own numbers, from a page that does not lie
      assert.equal(real.ratio, 2, "this browser has page ratio 2");
      // The window is not always 800x600 inside (CI's Chrome leaves room for its own bars). Whatever it is, it must
      // not be what the "size" lie says, or the test could not tell the two apart.
      assert.notEqual(real.innerWidth, 1000);
      assert.notEqual(real.innerHeight, 700);
      await s.navigate(liar());
      await checkTheLie(s);
      const normal = await s.shot();
      near(normal.width, real.innerWidth, 1, "default width");
      near(normal.height, real.innerHeight, 1, "default height");
      const high = await s.shot({ detail: "high" });
      near(high.width, 2 * real.innerWidth, 2, "high width");
      near(high.height, 2 * real.innerHeight, 2, "high height");
    }));

    test(`a page that lies about its ${lie} still gets a full-page shot of the whole page, at both sizes`, () => rig.withSession(async (s) => {
      await s.navigate(liar("&h=1200"));
      await checkTheLie(s);
      const before = await s.pageNumbers(); // scroll size is not one of the lies
      assert.equal(before.scrollHeight, TALL);
      const normal = await s.shot({ fullPage: true });
      near(normal.width, before.scrollWidth, 2, "default width");
      near(normal.height, TALL, 2, "default height");
      const after = await s.pageNumbers(); // the first full-page shot may hide the headless scrollbar
      const high = await s.shot({ fullPage: true, detail: "high" });
      near(high.width, 2 * after.scrollWidth, 2, "high width");
      near(high.height, 2 * TALL, 2, "high height");
    }));
  }

  // DIAGNOSTIC, TEMPORARY (to be removed): where does the fonts-lie full-page shot hang in CI?
  for (const path of ["/liar?lie=fonts&h=1200", "/liar?lie=size&h=1200", "/tall?h=1200"]) {
    test(`ZZ diagnostic ${path}`, () => rig.withSession(async (s) => {
      const lines = [];
      const timed = async (label, promise) => {
        const t = Date.now();
        const result = await Promise.race([promise.then((v) => ({ v }), (e) => ({ e })), new Promise((r) => setTimeout(() => r({ timeout: true }), 20000))]);
        lines.push(`${label}: ${result.timeout ? "TIMEOUT 20 s" : result.e ? "ERROR " + String(result.e.message).split("\n")[0] : "ok"} ${Date.now() - t} ms`);
        return result.v;
      };
      lines.push("browser: " + JSON.stringify(await (await fetch(`${rig.browser.endpoint}/json/version`)).json().then((j) => j.Browser)));
      await s.navigate(path);
      lines.push("main world: " + JSON.stringify(await s.session.page.evaluate(() => ({ vis: document.visibilityState, focus: document.hasFocus(), ready: document.readyState }))));
      const cdp = await s.session.page.context().newCDPSession(s.session.page);
      try {
        for (const round of [1, 2]) {
          const tree = await timed(`r${round} getFrameTree`, cdp.send("Page.getFrameTree"));
          const world = await timed(`r${round} createIsolatedWorld`, cdp.send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "chrome-mcp-screenshot" }));
          lines.push(`r${round} context id ${world?.executionContextId}`);
          const read = await timed(`r${round} fonts.ready + sizes in isolated world`, cdp.send("Runtime.evaluate", { contextId: world.executionContextId, awaitPromise: true, returnByValue: true, expression: "(async () => { await document.fonts.ready; return { ratio: window.devicePixelRatio, width: window.innerWidth, height: window.innerHeight }; })()" }));
          lines.push(`r${round} read ${JSON.stringify(read?.result?.value)}`);
          const metrics = await timed(`r${round} getLayoutMetrics`, cdp.send("Page.getLayoutMetrics"));
          const size = metrics?.cssContentSize;
          for (const scale of [0.5, 1]) {
            const shot = await timed(`r${round} captureScreenshot full page scale ${scale}`, cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: size.width, height: size.height, scale } }));
            lines.push(`r${round} scale ${scale} -> ${shot?.data ? Buffer.from(shot.data, "base64").readUInt32BE(16) + "x" + Buffer.from(shot.data, "base64").readUInt32BE(20) : "no data"}`);
          }
        }
        for (const n of [1, 2]) {
          const buf = await timed(`playwright page.screenshot fullPage #${n}`, s.session.page.screenshot({ fullPage: true, type: "png", timeout: 20000 }));
          lines.push(`playwright #${n} -> ${buf ? buf.readUInt32BE(16) + "x" + buf.readUInt32BE(20) : "no data"}`);
        }
      } finally { await cdp.detach().catch(() => {}); }
      assert.fail("\n" + lines.join("\n"));
    }));
  }
});

describe("chrome_screenshot size at page ratio 1", { skip: SKIP, timeout: 240000 }, () => {
  let rig;
  before(async () => { hush(); rig = await startRig("r1", { windowSize: [800, 600] }); }, { timeout: 90000 });
  after(async () => { try { await rig?.stop(); } finally { unhush(); } });

  test("criterion 3: with ratio 1 the default and detail high are the same size, innerWidth by innerHeight", () => rig.withSession(async (s) => {
    await s.navigate("/fixed");
    const page = await s.pageNumbers();
    assert.equal(page.ratio, 1, "this browser has page ratio 1");
    const normal = await s.shot();
    const high = await s.shot({ detail: "high" });
    assert.deepEqual([high.width, high.height], [normal.width, normal.height], "the two sizes are the same");
    near(normal.width, page.innerWidth, 1, "image width");
    near(normal.height, page.innerHeight, 1, "image height");
  }));
});

describe("chrome_screenshot in tools/list", () => {
  let server, client, stateDir;
  before(async () => {
    hush();
    stateDir = mkdtempSync(join(tmpdir(), "chrome-mcp-shot-list-"));
    // Nothing connects: tools/list needs no browser. Port 9 refuses at once.
    process.env.CDP_ENDPOINT = "http://127.0.0.1:9";
    process.env.CHROME_MCP_STATE_DIR = stateDir;
    server = await import("../index.js?list");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.createMcpServer(server.newSession()).connect(serverSide);
    client = new Client({ name: "screenshot-scale-test", version: "0" });
    await client.connect(clientSide);
  });
  after(async () => { try { await client?.close(); } finally { unhush(); removeQuietly(stateDir); } });

  test("criterion 9: fullPage is unchanged, detail is optional and allows only high, the description says when", async () => {
    const { tools } = await client.listTools();
    const entry = tools.find((t) => t.name === "chrome_screenshot");
    const { properties, required = [] } = entry.inputSchema;
    assert.deepEqual(properties.fullPage, { type: "boolean", description: "Capture full scrollable page", default: false });
    assert.ok(properties.detail, "detail is in the schema");
    assert.equal(properties.detail.type, "string");
    assert.deepEqual(properties.detail.enum, ["high"], "detail allows only high");
    assert.ok(!required.includes("detail"), "detail is optional");
    for (const phrase of ["detail", '"high"']) assert.ok(entry.description.includes(phrase), `the description names ${phrase}`);
    assert.match(entry.description, /small print|small text/);
    assert.match(entry.description, /screen/);
  });
});
