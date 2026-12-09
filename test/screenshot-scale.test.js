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

// The pages. /fixed fits the window and never scrolls. /tall?h=N scrolls and is
// N CSS pixels high. /bands is 2400 high in four colour bands of 600.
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

  // Not a numbered criterion: the clip is built by this server now, so a wrong
  // scroll offset or zoom would show here.
  test("a scrolled page's shot shows the scrolled area, not the top", () => rig.withSession(async (s) => {
    await s.navigate("/bands");
    const top = await s.shot();
    await s.session.page.evaluate(() => window.scrollTo(0, 600));
    const scrolled = await s.shot();
    assert.deepEqual([scrolled.width, scrolled.height], [top.width, top.height]);
    assert.notEqual(scrolled.data, top.data, "the image changed with the scroll position");
  }));

  test("a pinch-zoomed page still gives innerWidth by innerHeight, and twice that with detail high", () => rig.withSession(async (s) => {
    await s.navigate("/fixed");
    const page = await s.pageNumbers();
    const cdp = await s.session.page.context().newCDPSession(s.session.page);
    try {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
      const normal = await s.shot();
      near(normal.width, page.innerWidth, 1, "default width");
      near(normal.height, page.innerHeight, 1, "default height");
      const high = await s.shot({ detail: "high" });
      near(high.width, 2 * page.innerWidth, 2, "high width");
      near(high.height, 2 * page.innerHeight, 2, "high height");
    } finally {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 }).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  }));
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
