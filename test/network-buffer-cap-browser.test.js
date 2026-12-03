// The network buffer cap, on a real browser (Jarvis #1130).
//
// A throwaway headless Chromium, on its own temporary profile and a free port,
// loads a page from a server on 127.0.0.1. Playwright is connected to it over
// CDP, the way chrome-mcp connects. A response over 1 MB must be unreadable
// afterwards: with the cap, Chromium never keeps the body, so Playwright's
// `response.body()` fails. A response under 1 MB is still readable, so the
// test proves a cap and not a broken body read. Without the patch, the big
// body is kept and read back, and this test fails.
//
// It never touches the browser on port 9222. It finds a browser the way
// test/teams.test.js does (CHROME_BIN in CI) and fails, never skips, when CI
// has none. Off CI, with no browser installed, it skips.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const BIG_BYTES = 3 * 1024 * 1024;
const SMALL_BYTES = 100 * 1024;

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
const NO_BROWSER = BROWSER || !!process.env.CI ? false : "no headless browser installed";

// An empty page, and the two bodies the test fetches from it.
function startSite() {
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>cap</title>");
    } else if (req.url === "/small" || req.url === "/big") {
      const body = Buffer.alloc(req.url === "/big" ? BIG_BYTES : SMALL_BYTES, 97);
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length, "cache-control": "no-store" });
      res.end(body);
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function startBrowser() {
  const profile = mkdtempSync(join(tmpdir(), "chrome-mcp-cap-test-"));
  const child = spawn(BROWSER.bin, [...BROWSER.args, "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], detached: true });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      // The whole process group, so no helper process outlives the test.
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      await exited;
    }
    child.stderr.destroy();
    // Chrome's helper processes can still be writing to the profile for a moment
    // after the main process is gone, so retry the removal. A leftover temporary
    // folder never fails the test or keeps the run alive.
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* temporary folder */ }
  };
  try {
    const ws = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("headless browser did not start")), 60000);
      child.stderr.on("data", (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`headless browser exited ${code}`)); });
    });
    return { endpoint: ws, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

describe("the network buffer cap, against a throwaway headless browser", { skip: NO_BROWSER, timeout: 180000 }, () => {
  let site, browserHandle, siteUrl;
  before(async () => {
    assert.ok(BROWSER, "CI must provide a headless browser (CHROME_BIN)");
    site = await startSite();
    siteUrl = `http://127.0.0.1:${site.address().port}`;
    browserHandle = await startBrowser();
  });
  after(async () => {
    try { await browserHandle?.stop(); }
    finally {
      site?.closeAllConnections();
      await new Promise((resolve) => (site ? site.close(resolve) : resolve()));
    }
  });

  test("a response over 1 MB cannot be read back, and one under 1 MB can", async () => {
    const browser = await chromium.connectOverCDP(browserHandle.endpoint);
    try {
      const context = browser.contexts()[0] ?? await browser.newContext();
      const page = await context.newPage();
      const fetched = async (path) => {
        const response = page.waitForResponse((r) => new URL(r.url()).pathname === path);
        await page.evaluate((p) => fetch(p).then((r) => r.arrayBuffer()), path);
        const done = await response;
        await done.finished();
        return done;
      };
      await page.goto(siteUrl, { waitUntil: "domcontentloaded" });

      // One at a time, so the small body is read before the big one can push
      // it out of the 1 MB total: this proves a cap, not a broken body read.
      const small = await fetched("/small");
      assert.equal((await small.body()).length, SMALL_BYTES, "a body under the cap is still readable");
      const big = await fetched("/big");
      // Chromium's own answer for a body it did not keep, not any error: a closed
      // page or a dropped connection would not match.
      await assert.rejects(() => big.body(), /Protocol error \(Network\.getResponseBody\): .*(evicted from inspector cache|No resource with given identifier)/,
        "a body over the cap is not kept, so it cannot be read");
    } finally {
      await browser.close();
    }
  });

  // The exact parameters on the wire. A 3 MB body is over the per-resource
  // limit alone, so the behaviour test above would pass with only that limit set.
  // This reads Playwright's own protocol log (DEBUG=pw:protocol) from a child
  // process that connects to the same browser and opens one page.
  test("Playwright's Network.enable sends maxTotalBufferSize and maxResourceBufferSize of 1048576", async () => {
    const script = `import { chromium } from "playwright-core";
      const browser = await chromium.connectOverCDP(process.argv[1]);
      const context = browser.contexts()[0] ?? await browser.newContext();
      await (await context.newPage()).goto(process.argv[2]);
      await browser.close();`;
    const { stderr } = await promisify(execFile)(process.execPath,
      ["--input-type=module", "-e", script, browserHandle.endpoint, siteUrl],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, DEBUG: "pw:protocol" }, timeout: 60000 });
    const sends = stderr.split("\n")
      .map((line) => line.match(/SEND ► (\{.*\})\s*$/)?.[1])
      .filter(Boolean).map((json) => JSON.parse(json))
      .filter((message) => message.method === "Network.enable");
    assert.ok(sends.length >= 1, "Playwright sent Network.enable");
    for (const send of sends) {
      assert.deepEqual(send.params, { maxTotalBufferSize: 1048576, maxResourceBufferSize: 1048576 });
    }
  });
});
