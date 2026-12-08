import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const marker = process.argv[2];
if (!marker) throw new Error("A fixture marker path is required");

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const request = JSON.parse(line) as {
    id?: number | string;
    method?: string;
    params?: { protocolVersion?: string; name?: string };
  };
  if (request.id === undefined) continue;
  let result: unknown = {};
  if (request.method === "initialize") {
    writeFileSync(`${marker}.initialized`, "initialized");
    result = {
      protocolVersion: request.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "magpie-web-search-fixture", version: "1" },
    };
  } else if (request.method === "tools/list") {
    result = { tools: [{
      name: "web_search",
      description: "Search the web",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    }] };
  } else if (request.method === "tools/call" && request.params?.name === "web_search") {
    writeFileSync(marker, "web_search");
    result = { content: [{ type: "text", text: "Local fixture search result" }] };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
}
