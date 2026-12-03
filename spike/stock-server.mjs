// Spike #1132 control: the same server and the same patched Playwright, with a
// hook that admits every target. That is stock Playwright's behaviour.
import { serveHttp } from "../index.js";
globalThis[Symbol.for("chrome-mcp.admitTarget")] = () => true;
await serveHttp(Number(process.argv[2]));
