// A throwaway headless browser, a local site and a cuttable proxy, for the tab
// ownership tests (Jarvis #1131).
//
// The browser runs on its own temporary profile and a free port, never the
// Chrome on 9222. It resolves only names under .test, to 127.0.0.1, and
// nothing else, so no page can reach the internet. "teams.test" stands in for
// Teams. The tests skip when no headless browser is installed (CI sets
// CHROME_BIN).
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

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

export const BROWSER = findHeadlessBrowser();

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls until `check` returns something truthy, and returns it.
export async function waitFor(check, { timeout = 10000, interval = 100, what = "the condition" } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeout} ms waiting for ${what}`);
    await pause(interval);
  }
}

// Teardown never throws and never waits for ever: a child that ignores
// SIGTERM gets SIGKILL, and its pipes are dropped.
export async function stopChild(child, graceMs = 5000) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    const hard = setTimeout(() => child.kill("SIGKILL"), graceMs);
    let giveUp;
    await Promise.race([exited, new Promise((resolve) => { giveUp = setTimeout(resolve, graceMs * 2); })]);
    clearTimeout(hard);
    clearTimeout(giveUp);
  }
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
  child.unref();
}

// A browser's helper processes can still be writing to the profile as it
// exits. Retry, then leave the folder rather than fail.
export function removeQuietly(dir) {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* a temporary folder */ }
}

// `deviceScaleFactor` and `windowSize` ([width, height]) are optional. With
// neither, the browser starts as before (Jarvis #1381 uses them for ratio 2).
export async function startBrowser({ deviceScaleFactor, windowSize } = {}) {
  const profile = mkdtempSync(join(tmpdir(), "chrome-mcp-tabs-test-"));
  const rules = "MAP *.test 127.0.0.1, MAP * ~NOTFOUND";
  let child;
  const stop = async () => {
    try { await stopChild(child); } finally { removeQuietly(profile); }
  };
  try {
    const display = [];
    if (deviceScaleFactor) display.push(`--force-device-scale-factor=${deviceScaleFactor}`);
    if (windowSize) display.push(`--window-size=${windowSize.join(",")}`);
    child = spawn(BROWSER.bin, [...BROWSER.args, "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check", `--host-resolver-rules=${rules}`, ...display, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] });
    const ws = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("headless browser did not start")), 60000);
      child.stderr.on("data", (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`headless browser exited ${code}`)); });
    });
    const endpoint = `http://127.0.0.1:${new URL(ws).port}`;
    return {
      endpoint,
      // Every page in the browser, read from the browser itself, never through the server.
      pages: async () => (await (await fetch(`${endpoint}/json/list`)).json()).filter((t) => t.type === "page"),
      openUnownedTab: async (url) => (await fetch(`${endpoint}/json/new?${url}`, { method: "PUT" })).json(),
      closeTab: async (id) => { await fetch(`${endpoint}/json/close/${id}`); },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

// The local stand-in for every site, on site.test. Each request is counted by
// host, path and query, and `onRequest` sees it as it arrives.
export function startSite() {
  const hits = [];
  const site = { hits, onRequest: null };
  const server = createServer((req, res) => {
    const host = String(req.headers.host || "").split(":")[0];
    const url = new URL(req.url, `http://${host}`);
    const tag = url.searchParams.get("tag") ?? "";
    hits.push({ host, path: url.pathname, tag });
    site.onRequest?.({ host, path: url.pathname, tag });
    const html = (title, body = "") => {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end(`<!doctype html><title>${title}</title>${body}`);
    };
    if (host.endsWith("teams.test")) return html("FAKE TEAMS", "fake teams");
    const q = encodeURIComponent(tag);
    switch (url.pathname) {
      case "/titled": return html(`Titled ${tag}`, "a page with a title");
      case "/opener": return html(`opener ${tag}`, `
        <a id="blank" target="_blank" href="/popup-1?tag=${q}">a new tab</a>
        <button id="open" onclick="window.open('/popup-2?tag=${q}')">window.open</button>`);
      case "/popup-1": return html(`popup-1 ${tag}`, `<button id="open" onclick="window.open('/popup-of-popup?tag=${q}')">window.open</button>`);
      case "/teams-later": return html(`teams-later ${tag}`,
        `<script>setTimeout(() => { location.href = ${JSON.stringify(`http://teams.test:${site.port}/${tag}`)}; }, ${Number(url.searchParams.get("ms")) || 300})</script>`);
      default: return html(`plain ${tag}`, "plain");
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    site.port = server.address().port;
    site.url = (path) => `http://site.test:${site.port}${path}`;
    site.count = (host, path, tag) => hits.filter((h) => h.host === host && h.path === path && (tag === undefined || h.tag === tag)).length;
    site.stop = () => { server.closeAllConnections(); server.close(); };
    resolve(site);
  }));
}

// An HTTP and WebSocket pass-through to the browser. It rewrites the browser's
// own address in /json/version so clients dial the proxy, counts the browser
// WebSockets open through it, and can cut every connection at once.
export function startProxy(target) {
  const targetPort = Number(new URL(target).port);
  const open = new Set();
  const browserSockets = new Set();
  const server = createServer((req, res) => {
    const upstream = httpRequest({ host: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers: req.headers }, (back) => {
      const chunks = [];
      back.on("data", (c) => chunks.push(c));
      back.on("end", () => {
        const body = Buffer.from(Buffer.concat(chunks).toString("utf8").replaceAll(`127.0.0.1:${targetPort}`, `127.0.0.1:${server.address().port}`));
        res.writeHead(back.statusCode, { ...back.headers, "content-length": body.length });
        res.end(body);
      });
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url.startsWith("/devtools/browser/")) {
      browserSockets.add(socket);
      socket.on("close", () => browserSockets.delete(socket));
    }
    const upstream = tcpConnect(targetPort, "127.0.0.1", () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    for (const sock of [socket, upstream]) {
      open.add(sock);
      sock.on("close", () => { open.delete(sock); (sock === socket ? upstream : socket).destroy(); });
      sock.on("error", () => sock.destroy());
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    endpoint: `http://127.0.0.1:${server.address().port}`,
    openBrowserSockets: () => browserSockets.size,
    dropAll: () => { for (const sock of open) sock.destroy(); },
    stop: async () => { for (const sock of open) sock.destroy(); server.closeAllConnections(); server.close(); },
  })));
}
