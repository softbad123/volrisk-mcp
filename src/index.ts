#!/usr/bin/env node
/**
 * index.ts -- volrisk-mcp server entry (stdio transport).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS } from "./tools.js";

const server = new McpServer({
  name: "volrisk-mcp",
  version: "0.1.0",
});

for (const t of TOOLS) {
  server.registerTool(
    t.name,
    { description: t.description, inputSchema: t.shape },
    async (args: Record<string, unknown>) =>
      (t.handler as (a: Record<string, unknown>) => Promise<unknown>)(args) as never
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[volrisk-mcp] ready on stdio; tools:", TOOLS.map((t) => t.name).join(", "));
