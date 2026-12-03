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
import { spawn } from "node:child_process";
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

// A page that fetches both bodies, and the bodies themselves.
function startSite() {
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><title>cap</title><script>
        Promise.all([fetch("/small").then((r) => r.arrayBuffer()), fetch("/big").then((r) => r.arrayBuffer())])
          .then(() => { document.title = "done"; });
      </script>`);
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
    "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    child.stderr.destroy();
    rmSync(profile, { recursive: true, force: true });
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
    await browserHandle?.stop();
    await new Promise((resolve) => (site ? site.close(resolve) : resolve()));
  });

  test("a response over 1 MB cannot be read back, and one under 1 MB can", async () => {
    const browser = await chromium.connectOverCDP(browserHandle.endpoint);
    try {
      const context = browser.contexts()[0] ?? await browser.newContext();
      const page = await context.newPage();
      const responses = new Map();
      page.on("response", (response) => { responses.set(new URL(response.url()).pathname, response); });
      await page.goto(siteUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.title === "done", null, { timeout: 60000 });
      const big = responses.get("/big");
      const small = responses.get("/small");
      assert.ok(big && small, "the page fetched both responses");
      await big.finished();
      await small.finished();

      assert.equal((await small.body()).length, SMALL_BYTES, "a body under the cap is still readable");
      await assert.rejects(() => big.body(), "a body over the cap is not kept, so it cannot be read");
    } finally {
      await browser.close();
    }
  });
});
