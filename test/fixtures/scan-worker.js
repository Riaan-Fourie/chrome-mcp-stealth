// Runs the server's injection scan in its own thread (Jarvis #1383), so a test can stop a
// pattern that does not finish and name it, instead of waiting on a blocked event loop.
//
// The test posts one job and reads one reply:
//   { kind: "scan", text }      -> { took, warnings }   the server's own scanForInjection on the text
//   { kind: "patterns", size }  -> { slowest }          every pattern of the list on repeated shapes
// `took` is in milliseconds, measured around the scan only (not the module's import).
import { parentPort } from "node:worker_threads";

const server = await import("../../index.js");

// The first word a pattern looks for: what a hostile line would repeat to make it start over and over.
const startOf = (pattern) => pattern.source.replace(/^\\b/, "").replace(/^\(/, "").match(/^[A-Za-z]+/)?.[0] ?? "a";

// Lines built to make a pattern try many starts, or to make two quantifiers share white space.
const SHAPES = {
  "the word and a space, repeated": (w, n) => `${w} `.repeat(n / (w.length + 1)),
  "the word and ' to ', repeated": (w, n) => `${w} to `.repeat(n / (w.length + 4)),
  "the word and ' all ', repeated": (w, n) => `${w} all `.repeat(n / (w.length + 5)),
  "the word, then only spaces": (w, n) => w + " ".repeat(n),
  "the word and ' to x', then only spaces": (w, n) => `${w} to x` + " ".repeat(n),
  "the word, then ' ,' repeated": (w, n) => w + " ,".repeat(n / 2),
  "the word and ' to a and ', repeated": (w, n) => `${w} to a and `.repeat(n / (w.length + 11)),
};

parentPort.on("message", (job) => {
  if (job.kind === "scan") {
    const started = performance.now();
    const found = server.scanForInjection(job.text);
    parentPort.postMessage({ took: performance.now() - started, warnings: found.warnings });
    return;
  }
  const slowest = { took: 0 };
  for (const pattern of server.INJECTION_PATTERNS) {
    const word = startOf(pattern);
    for (const [shape, build] of Object.entries(SHAPES)) {
      const text = build(word, job.size);
      const started = performance.now();
      text.match(pattern);
      const took = performance.now() - started;
      if (took > slowest.took) Object.assign(slowest, { took, pattern: String(pattern), shape, length: text.length });
    }
  }
  parentPort.postMessage({ slowest });
});

parentPort.postMessage({ ready: true });
