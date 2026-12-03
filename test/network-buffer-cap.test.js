// The network buffer cap, static checks (Jarvis #1130). No browser, and this
// file never skips anywhere: it is the guard that fails CI when an upgrade or a
// reinstall brings back Playwright's uncapped network buffer.
//
// The one function `checkNetworkBufferCap` (index.js) decides whether the cap
// is present. The server's start line and the first test below both use it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkNetworkBufferCap, startLine } from "../index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// Every server this file starts lists its tabs in a temporary folder, never
// the real one (Jarvis #1131).
process.env.CHROME_MCP_STATE_DIR = mkdtempSync(join(tmpdir(), "chrome-mcp-cap-state-"));
process.once("exit", () => rmSync(process.env.CHROME_MCP_STATE_DIR, { recursive: true, force: true }));
const ENTRY = join(ROOT, "index.js");
const read = (...parts) => readFileSync(join(ROOT, ...parts), "utf8");
const json = (...parts) => JSON.parse(read(...parts));
const LIMITS = "{ maxTotalBufferSize: 1048576, maxResourceBufferSize: 1048576 }";

describe("the installed playwright-core", () => {
  test("is the pinned version, and its Network.enable send carries both 1 MB limits", () => {
    const result = checkNetworkBufferCap();
    assert.deepEqual(result.problems, []);
    assert.equal(result.present, true);
  });

  test("the library's own file sends both limits (read directly, not through the check)", () => {
    const source = readFileSync(join(ROOT, "node_modules", "playwright-core", "lib", "server", "chromium", "crNetworkManager.js"), "utf8");
    assert.match(source, /send\("Network\.enable", \{ maxTotalBufferSize: 1048576, maxResourceBufferSize: 1048576 \}\)/);
  });
});

// A temporary copy of just enough of the library's layout for the check.
function fakeLibrary({ version = "1.58.2", chromium = { "crNetworkManager.js": `session.send("Network.enable", ${LIMITS})` } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chrome-mcp-cap-lib-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "playwright-core", version }));
  mkdirSync(join(dir, "lib", "server", "chromium"), { recursive: true });
  for (const [name, source] of Object.entries(chromium)) writeFileSync(join(dir, "lib", "server", "chromium", name), source);
  return dir;
}
const checkFake = (options) => {
  const dir = fakeLibrary(options);
  try { return checkNetworkBufferCap(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

describe("the check fails when the cap is not there", () => {
  test("a copy with both limits passes (the control)", () => {
    assert.deepEqual(checkFake(), { present: true, problems: [] });
  });

  test("another version of playwright-core fails", () => {
    for (const version of ["1.58.1", "1.59.0", "1.50.0"]) {
      const result = checkFake({ version });
      assert.equal(result.present, false, version);
      assert.match(result.problems.join("\n"), new RegExp(`playwright-core is ${version.replaceAll(".", "\\.")}`));
    }
  });

  test("a send with no limits, one limit, or another limit fails", () => {
    for (const send of [
      'session.send("Network.enable")',
      'session.send("Network.enable", {})',
      'session.send("Network.enable", { maxTotalBufferSize: 1048576 })',
      'session.send("Network.enable", { maxResourceBufferSize: 1048576 })',
      'session.send("Network.enable", { maxTotalBufferSize: 1048576, maxResourceBufferSize: 1000000 })',
      'session.send("Network.enable", { maxTotalBufferSize: 200000000, maxResourceBufferSize: 1048576 })',
      "session.send('Network.enable')",
    ]) {
      const result = checkFake({ chromium: { "crNetworkManager.js": send } });
      assert.equal(result.present, false, send);
      assert.match(result.problems.join("\n"), /without (maxTotalBufferSize|maxResourceBufferSize)/, send);
    }
  });

  test("one uncapped send among several fails, in any file under lib/server/chromium", () => {
    const result = checkFake({ chromium: {
      "crNetworkManager.js": `session.send("Network.enable", ${LIMITS})`,
      "crOther.js": 'other.send("Network.enable")',
    } });
    assert.equal(result.present, false);
    assert.match(result.problems.join("\n"), /crOther\.js/);
  });

  test("a use of Network.enable the check cannot read fails, rather than passes", () => {
    for (const source of [
      `const method = "Network.enable"; session.send(method, ${LIMITS});`,
      `session.send("Network.enable", ${LIMITS}); session.send("Network.enable", options);`,
    ]) {
      const result = checkFake({ chromium: { "crNetworkManager.js": source } });
      assert.equal(result.present, false, source);
    }
  });

  test("no send at all, or a library that cannot be read, fails", () => {
    assert.equal(checkFake({ chromium: { "crNetworkManager.js": "// nothing here" } }).present, false);
    assert.equal(checkNetworkBufferCap(join(tmpdir(), "chrome-mcp-no-such-library")).present, false);
  });
});

describe("package.json and the lock file", () => {
  const pkg = json("package.json");
  const lock = json("package-lock.json");

  test("playwright-core is pinned to exactly 1.58.2, and so is patch-package", () => {
    assert.equal(pkg.dependencies["playwright-core"], "1.58.2");
    assert.match(pkg.dependencies["patch-package"], /^\d+\.\d+\.\d+$/);
  });

  test("the lock file agrees with package.json", () => {
    const root = lock.packages[""];
    assert.equal(lock.version, pkg.version);
    assert.equal(root.version, pkg.version);
    assert.deepEqual(root.dependencies, pkg.dependencies);
    assert.deepEqual(root.engines, pkg.engines);
    assert.equal(lock.packages["node_modules/playwright-core"].version, "1.58.2");
    assert.equal(lock.packages["node_modules/patch-package"].version, pkg.dependencies["patch-package"]);
  });

  test("the patch is committed, applied at install, and a patch that cannot apply fails the install", () => {
    assert.match(pkg.scripts.postinstall, /^patch-package --error-on-fail$/);
    const patch = read("patches", "playwright-core+1.58.2.patch");
    assert.match(patch, /^\+\s+session\.send\("Network\.enable", \{ maxTotalBufferSize: 1048576, maxResourceBufferSize: 1048576 \}\),$/m);
    assert.match(patch, /node_modules\/playwright-core\/lib\/server\/chromium\/crNetworkManager\.js/);
  });
});

describe("the diff", () => {
  test("no file in node_modules is tracked, and no chrome-mcp tool reads a response body", () => {
    assert.equal(execFileSync("git", ["ls-files", "node_modules"], { cwd: ROOT, encoding: "utf8" }).trim(), "");
    const source = read("index.js");
    assert.doesNotMatch(source, /\.body\(\)/);
    assert.doesNotMatch(source, /getResponseBody/);
    for (const line of source.split("\n").filter((l) => /\.(text|json|arrayBuffer|buffer)\(\)/.test(l))) {
      assert.match(line, /fetch\(/, `a body read that is not Node's own fetch of the browser's /json endpoint: ${line.trim()}`);
    }
  });
});

describe("this file runs in CI and never skips", () => {
  test("no skip, todo or only in this file, and CI runs every test file", () => {
    const own = read("test", "network-buffer-cap.test.js");
    const code = own.replace(/^\s*\/\/.*$/gm, "");
    for (const w of ["skip", "todo", "only"]) assert.doesNotMatch(code, new RegExp(`\\b${w}\\b\\s*[:(]|\\.${w}\\b`), w);
    assert.match(json("package.json").scripts.test, /test\/\*\.test\.js/);
    assert.match(read(".github", "workflows", "ci.yml"), /run: npm test/);
  });
});

// The start line comes from the same check. A real server, a dead CDP endpoint:
// it makes no browser connection at start.
function startLines(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, ...args], {
      stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, CDP_ENDPOINT: "http://127.0.0.1:9" },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    const done = (fn, value) => { clearTimeout(timer); clearInterval(watch); child.kill("SIGKILL"); child.stderr.destroy(); child.stdin.destroy(); fn(value); };
    const timer = setTimeout(() => done(reject, new Error(`no start line in time: ${JSON.stringify(stderr)}`)), 15000);
    child.stderr.on("data", (d) => { stderr += d; });
    const watch = setInterval(() => { if (stderr.includes("buffer cap")) done(resolve, stderr.split("\n").filter(Boolean)); }, 20);
    child.once("exit", (code) => done(reject, new Error(`exited ${code}: ${stderr}`)));
  });
}

// #1131 extends the same line with the tab limits in effect (the defaults here)
// and the state folder.
const LIMITS_FIELDS = "tab idle 2 hours, blank idle 10 minutes, cap 5 tabs per session, disconnect after 5 minutes, "
  + `state dir ${process.env.CHROME_MCP_STATE_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;

describe("the start line says whether the cap is present", () => {
  test("http: the serving line carries the cap state", async () => {
    const port = 33000 + Math.floor(Math.random() * 1000);
    const lines = await startLines(["--http", String(port)]);
    assert.equal(lines.filter((l) => l.includes("buffer cap")).length, 1);
    assert.match(lines.find((l) => l.includes("buffer cap")),
      new RegExp(`^chrome-mcp: serving every session on http://127\\.0\\.0\\.1:${port}/mcp \\(CDP http://127\\.0\\.0\\.1:9, buffer cap 1 MB: present, ${LIMITS_FIELDS}\\)$`));
  });

  test("stdio: a serving line carries the cap state", async () => {
    const lines = await startLines([]);
    assert.equal(lines.filter((l) => l.includes("buffer cap")).length, 1);
    assert.match(lines.find((l) => l.includes("buffer cap")),
      new RegExp(`^chrome-mcp: serving over stdio \\(CDP http://127\\.0\\.0\\.1:9, buffer cap 1 MB: present, ${LIMITS_FIELDS}\\)$`));
  });

  test("the field comes from the check: MISSING exactly when the check says not present", () => {
    for (const options of [{}, { version: "1.58.1" }, { chromium: { "crNetworkManager.js": 'session.send("Network.enable")' } }]) {
      const dir = fakeLibrary(options);
      try {
        const expected = checkNetworkBufferCap(dir).present ? "present" : "MISSING";
        assert.match(startLine("over stdio", "http://127.0.0.1:9", dir), new RegExp(`buffer cap 1 MB: ${expected}, tab idle `));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const missing = fakeLibrary({ version: "1.58.1" });
    try { assert.match(startLine("over stdio", "http://127.0.0.1:9", missing), /buffer cap 1 MB: MISSING, tab idle /); }
    finally { rmSync(missing, { recursive: true, force: true }); }
  });

  test("index.js builds both start lines with startLine and has no second check", () => {
    const source = read("index.js");
    assert.equal((source.match(/startLine\(/g) ?? []).length, 3, "the definition and the two start paths");
    assert.equal((source.match(/function checkNetworkBufferCap/g) ?? []).length, 1);
  });
});
