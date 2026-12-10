#!/usr/bin/env node

import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  Server,
  serveStdio,
  setToolsCallHandler,
  setToolsListHandler,
} from "../mcp-sdk/server.js";
import type { Tool } from "../mcp-sdk/types.js";

function numberFromEnv(name: string): number {
  const value = process.env[name];
  if (!value) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const spawnLogPath = process.env.MODERN_MCP_SPAWN_LOG;
if (spawnLogPath) {
  appendFileSync(spawnLogPath, `${process.pid}:${process.cwd()}\n`, "utf8");
}

const startDelayMs = numberFromEnv("MODERN_MCP_START_DELAY_MS");
if (startDelayMs > 0) {
  await delay(startDelayMs);
}

const serverName = process.env.MODERN_MCP_NAME ?? "modern-mcp-server";

const handle = serveStdio(
  (ctx) => {
    const server = new Server(
      { name: serverName, version: "1.0.0" },
      { capabilities: { tools: {} } }
    );

    setToolsListHandler(server, async () => {
      const tools: Tool[] = [
        {
          name: "echo",
          description: "Echo input with cwd and server era",
          inputSchema: {
            type: "object",
            properties: {
              value: { type: "string" },
            },
          },
        },
        {
          name: "array_result",
          description: "Return non-object structuredContent array",
          inputSchema: {
            type: "object",
            properties: {},
          },
          outputSchema: {
            type: "array",
            items: { type: "number" },
          } as unknown as Tool["outputSchema"],
        },
      ];
      return { tools };
    });

    setToolsCallHandler(server, async (request) => {
      if (request.params.name === "array_result") {
        const result = {
          content: [{ type: "text" as const, text: JSON.stringify([1, 2, 3]) }],
          structuredContent: [1, 2, 3],
        };
        return server.projectCallToolResult(result, {
          type: "array",
          items: { type: "number" },
        });
      }
      const value =
        request.params.arguments && typeof request.params.arguments.value === "string"
          ? request.params.arguments.value
          : "";
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              server: serverName,
              value,
              cwd: process.cwd(),
              era: ctx.era,
            }),
          },
        ],
      };
    });

    return server;
  },
  { legacy: "serve" }
);

process.on("SIGTERM", async () => {
  await handle.close();
  process.exit(0);
});
