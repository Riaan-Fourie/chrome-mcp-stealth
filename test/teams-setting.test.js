// The Teams block is a setting, off unless a settings file says "on" (Jarvis #1147).
//
// These cases need no browser. The loader is called with a path to a file the
// test writes under a temporary folder. The start line is read from a real
// server process started with a temporary HOME, so the default location
// (~/.config/jarvis/chrome-mcp.json) is resolved the way production resolves
// it. The real file on this machine is never read or written.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readTeamsSetting, isTeamsBlockOn, configureTeamsBlock } from "../index.js";

const ENTRY = fileURLToPath(new URL("../index.js", import.meta.url));
const LINE = /^chrome-mcp: Teams block/;

let dir;
before(() => { dir = mkdtempSync(join(tmpdir(), "chrome-mcp-setting-")); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const file = (name, content) => { const path = join(dir, name); writeFileSync(path, content); return path; };

describe("the settings loader", () => {
  test("only the exact string \"on\" switches the block on", () => {
    assert.deepEqual(readTeamsSetting(file("on.json", '{"teams_block": "on"}')), { on: true, reason: "settings file" });
  });

  test("no file means off, and says so", () => {
    assert.deepEqual(readTeamsSetting(join(dir, "missing.json")), { on: false, reason: "no settings file" });
  });

  test("a file with no teams_block key means off", () => {
    assert.deepEqual(readTeamsSetting(file("empty.json", "{}")), { on: false, reason: "no teams_block key" });
    assert.deepEqual(readTeamsSetting(file("other-key.json", '{"other": "on"}')), { on: false, reason: "no teams_block key" });
  });

  test("any other value means off", () => {
    for (const [name, value] of [["off", '"off"'], ["upper", '"ON"'], ["padded", '" on"'], ["true", "true"], ["one", "1"], ["null", "null"], ["list", '["on"]'], ["empty", '""']]) {
      assert.deepEqual(readTeamsSetting(file(`v-${name}.json`, `{"teams_block": ${value}}`)), { on: false, reason: "other value" }, value);
    }
  });

  test("a file that cannot be parsed or read means off", () => {
    mkdirSync(join(dir, "a-folder.json"));
    for (const path of [
      file("bad.json", '{"teams_block": "on"'),
      file("blank.json", ""),
      file("text.json", "teams_block=on"),
      file("array.json", '["on"]'),
      file("scalar.json", '"on"'),
      file("null.json", "null"),
      join(dir, "a-folder.json"),
    ]) assert.deepEqual(readTeamsSetting(path), { on: false, reason: "unreadable" }, path);
  });

  test("a loaded state is held until the next start, whatever the file does later", () => {
    const path = file("held.json", '{"teams_block": "on"}');
    const quiet = console.error;
    const lines = [];
    console.error = (line) => lines.push(line);
    try {
      assert.equal(configureTeamsBlock(path).on, true);
      assert.equal(isTeamsBlockOn(), true);
      writeFileSync(path, '{"teams_block": "off"}');
      assert.equal(isTeamsBlockOn(), true, "the file is read once, at start");
      assert.equal(configureTeamsBlock(join(dir, "missing.json")).on, false);
      assert.equal(isTeamsBlockOn(), false);
    } finally { console.error = quiet; }
    assert.deepEqual(lines, ["chrome-mcp: Teams block on (settings file)", "chrome-mcp: Teams block off (no settings file)"]);
  });
});

// Starts the real entry point with a temporary HOME and returns what it wrote to stderr.
async function startLines(args, settings) {
  const home = mkdtempSync(join(tmpdir(), "chrome-mcp-home-"));
  if (settings !== undefined) {
    mkdirSync(join(home, ".config", "jarvis"), { recursive: true });
    if (settings?.dir) mkdirSync(join(home, ".config", "jarvis", "chrome-mcp.json"));
    else if (settings) writeFileSync(join(home, ".config", "jarvis", "chrome-mcp.json"), settings.text);
  }
  // CDP_ENDPOINT points at a dead port: the server makes no browser connection at start.
  const child = spawn(process.execPath, [ENTRY, ...args], {
    stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, HOME: home, CDP_ENDPOINT: "http://127.0.0.1:9" },
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { stderr += d; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no start line in time: ${JSON.stringify(stderr)}`)), 15000);
      const watch = setInterval(() => {
        const ready = args[0] === "--http" ? stderr.includes("serving every session") : LINE.test(stderr);
        if (ready) { clearTimeout(timer); clearInterval(watch); resolve(); }
      }, 20);
      child.once("exit", (code) => { clearTimeout(timer); clearInterval(watch); reject(new Error(`exited ${code}: ${stderr}`)); });
    });
    await new Promise((r) => setTimeout(r, 200)); // a second line, if there were one, would be here
    return stderr.split("\n").filter(Boolean);
  } finally {
    child.kill("SIGKILL");
    child.stderr.destroy(); child.stdin.destroy();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("the start line, from a server started with a temporary HOME", () => {
  const port = () => String(33000 + Math.floor(Math.random() * 1000));
  const cases = [
    ["no settings file", undefined, "chrome-mcp: Teams block off (no settings file)"],
    ["the config folder exists but not the file", null, "chrome-mcp: Teams block off (no settings file)"],
    ["no teams_block key", { text: "{}" }, "chrome-mcp: Teams block off (no teams_block key)"],
    ["another value", { text: '{"teams_block": "off"}' }, "chrome-mcp: Teams block off (other value)"],
    ["invalid JSON", { text: "{nope" }, "chrome-mcp: Teams block off (unreadable)"],
    ["a folder in place of the file", { dir: true }, "chrome-mcp: Teams block off (unreadable)"],
    ["teams_block on", { text: '{"teams_block": "on"}' }, "chrome-mcp: Teams block on (settings file)"],
  ];
  for (const [name, settings, expected] of cases) {
    test(`stdio, ${name}: one line, ${expected.split(" ")[3]}`, async () => {
      const lines = await startLines([], settings);
      assert.deepEqual(lines.filter((l) => LINE.test(l)), [expected]);
      assert.equal(lines.length, 2, "the Teams line and the serving line, nothing else");
      assert.match(lines.find((l) => !LINE.test(l)), /^chrome-mcp: serving over stdio \(CDP /);
    });
    test(`http, ${name}: one line on its own, next to the serving line`, async () => {
      const lines = await startLines(["--http", port()], settings);
      assert.deepEqual(lines.filter((l) => LINE.test(l)), [expected]);
      assert.equal(lines.length, 2);
      assert.match(lines.find((l) => !LINE.test(l)), /^chrome-mcp: serving every session on http:\/\/127\.0\.0\.1:\d+\/mcp/);
    });
  }
});
