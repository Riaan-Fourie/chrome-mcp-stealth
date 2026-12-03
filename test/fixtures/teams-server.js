// Test-only entry point (Jarvis #1125): the real server, in stdio or HTTP mode,
// with one extra host on the Teams block. Tests point that host at a local
// server, so they prove the block without ever opening a real Teams page.
// The production entry point is index.js, which takes no such option.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, newSession, serveHttp } from "../../index.js";

const options = { extraTeamsHosts: ["teams.test"] };

if (process.argv[2] === "--http") await serveHttp(Number(process.argv[3]), options);
else await createMcpServer(newSession(options)).connect(new StdioServerTransport());
