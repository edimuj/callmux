import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client as LegacyV1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyV1StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server as LegacyV1Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport as LegacyV1StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport as LegacyV1SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { InMemoryTransport as LegacyV1InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolRequestSchema as LegacyV1CallToolRequestSchema,
  ListToolsRequestSchema as LegacyV1ListToolsRequestSchema,
  ToolListChangedNotificationSchema as LegacyV1ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  Client as V2Client,
  InMemoryTransport as V2InMemoryTransport,
  StreamableHTTPClientTransport as V2StreamableHTTPClientTransport,
} from "./mcp-sdk/client.js";
import {
  Server as V2Server,
  createMcpHandler,
  setToolsCallHandler,
  setToolsListHandler,
  toNodeHandler,
} from "./mcp-sdk/server.js";
import { CallmuxListener } from "./listener.js";
import { CallmuxProxy } from "./proxy.js";
import { UpstreamManager } from "./upstream.js";
import { CallCache } from "./cache.js";
import { hashBearerToken } from "./auth.js";
import type { Tool } from "./mcp-sdk/types.js";
import type { CallmuxConfig, ServerConfig } from "./types.js";

const MODERN_FIXTURE_PATH = fileURLToPath(
  new URL("./test-fixtures/modern-mcp-server.js", import.meta.url)
);
const LEGACY_FIXTURE_PATH = fileURLToPath(
  new URL("./test-fixtures/fake-mcp-server.js", import.meta.url)
);

interface WireRecord {
  method?: string;
  requestHeaders: Record<string, string>;
  responseStatus: number;
  responseSessionId: string | null;
  responseBody?: unknown;
}

function createInspectingFetch(records: WireRecord[], extraHeaders?: Record<string, string>) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reqHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        reqHeaders.set(k, v);
      }
    }
    let rpcMethod: string | undefined;
    if (typeof init?.body === "string") {
      try {
        const parsed = JSON.parse(init.body) as { method?: unknown };
        if (typeof parsed.method === "string") rpcMethod = parsed.method;
      } catch {}
    }
    const httpMethod = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const response = await fetch(input, { ...init, headers: reqHeaders });
    const record: WireRecord = {
      method: rpcMethod,
      requestHeaders: Object.fromEntries(reqHeaders.entries()),
      responseStatus: response.status,
      responseSessionId: response.headers.get("mcp-session-id"),
    };
    records.push(record);
    const contentType = response.headers.get("content-type") ?? "";
    if (httpMethod === "POST" && response.status !== 202 && response.status !== 204) {
      const rawText = await response.text();
      if (contentType.includes("application/json")) {
        try {
          record.responseBody = JSON.parse(rawText);
        } catch {}
      } else if (contentType.includes("text/event-stream")) {
        const dataLine = rawText.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine) {
          try {
            record.responseBody = JSON.parse(dataLine.slice(6));
          } catch {}
        }
      }
      return new Response(rawText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    return response;
  };
}

function listenerUrl(listener: CallmuxListener): string {
  const addr = listener.address();
  assert.ok(addr && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}/mcp`;
}

async function startModernHttpDownstream(options?: {
  onCall?: (name: string, args: Record<string, unknown> | undefined, req: Request | undefined, signal: AbortSignal) => Promise<{ content: Array<{ type: "text"; text: string }>; structuredContent?: unknown }>;
  arrayTool?: boolean;
}) {
  const handler = createMcpHandler(
    (ctx) => {
      const server = new V2Server(
        { name: "modern-http-downstream", version: "1.0.0" },
        { capabilities: { tools: {} } }
      );
      setToolsListHandler(server, async () => {
        const tools: Tool[] = [
          {
            name: "echo",
            description: "Echo input",
            inputSchema: {
              type: "object",
              properties: { value: { type: "string" } },
            },
          },
        ];
        if (options?.arrayTool) {
          tools.push({
            name: "array_result",
            description: "Return non-object structuredContent",
            inputSchema: { type: "object", properties: {} },
            outputSchema: {
              type: "array",
              items: { type: "number" },
            } as unknown as Tool["outputSchema"],
          });
        }
        return { tools };
      });
      setToolsCallHandler(server, async (request, callCtx) => {
        if (options?.onCall) {
          return options.onCall(
            request.params.name,
            request.params.arguments as Record<string, unknown> | undefined,
            ctx.requestInfo,
            callCtx.mcpReq.signal
          );
        }
        if (request.params.name === "array_result") {
          return server.projectCallToolResult(
            {
              content: [{ type: "text", text: JSON.stringify([1, 2, 3]) }],
              structuredContent: [1, 2, 3],
            },
            { type: "array", items: { type: "number" } }
          );
        }
        const value =
          request.params.arguments && typeof request.params.arguments.value === "string"
            ? request.params.arguments.value
            : "";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                server: "modern-http-downstream",
                value,
                era: ctx.era,
                header: ctx.requestInfo?.headers.get("x-tenant") ?? null,
              }),
            },
          ],
        };
      });
      return server;
    },
    { legacy: "reject" }
  );
  const nodeHandler = toNodeHandler(handler);
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    await nodeHandler(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    async close() {
      await handler.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

async function startLegacyHttpDownstream() {
  const sessions = new Map<
    string,
    { server: LegacyV1Server; transport: LegacyV1StreamableHTTPServerTransport }
  >();
  let toolSuffix = "v1";

  const createSessionServer = () => {
    const server = new LegacyV1Server(
      { name: "legacy-http-downstream", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true } } }
    );
    server.setRequestHandler(LegacyV1ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "echo",
          description: `Echo input (${toolSuffix})`,
          inputSchema: {
            type: "object",
            properties: { value: { type: "string" } },
          },
        },
      ],
    }));
    server.setRequestHandler(LegacyV1CallToolRequestSchema, async (request) => {
      const value =
        request.params.arguments && typeof request.params.arguments.value === "string"
          ? request.params.arguments.value
          : "";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ server: "legacy-http-downstream", value }),
          },
        ],
      };
    });
    return server;
  };

  const httpServer = createServer(async (req, res) => {
    const sid = req.headers["mcp-session-id"] as string | undefined;
    if (sid && sessions.has(sid)) {
      await sessions.get(sid)!.transport.handleRequest(req, res);
      return;
    }
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: string | number | null;
        method?: string;
      };
      if (body.method !== "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            error: { code: -32601, message: "Method not found" },
          })
        );
        return;
      }
      const server = createSessionServer();
      const transport = new LegacyV1StreamableHTTPServerTransport({
        sessionIdGenerator: () => `legacy-${sessions.size + 1}`,
        onsessioninitialized: (id) => {
          sessions.set(id, { server, transport });
        },
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(400).end();
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    async notifyToolsChanged() {
      toolSuffix = "v2";
      for (const { server } of sessions.values()) {
        await server.sendToolListChanged();
      }
    },
    async close() {
      for (const { server, transport } of sessions.values()) {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
      sessions.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

// ─── 1. Core Done-when Matrix ───────────────────────────────────

for (const cell of [
  { label: "HTTP 2026-07-28 downstream", kind: "http-modern" as const, expectedEra: "modern", expectedVersion: "2026-07-28" },
  { label: "HTTP 2025-11-25 downstream", kind: "http-legacy" as const, expectedEra: "legacy", expectedVersion: "2025-11-25" },
  { label: "stdio 2026-07-28 downstream", kind: "stdio-modern" as const, expectedEra: "modern", expectedVersion: "2026-07-28" },
  { label: "stdio 2025-11-25 downstream", kind: "stdio-legacy" as const, expectedEra: "legacy", expectedVersion: "2025-11-25" },
]) {
  test(`dual 2026-07-28 and 2025-11-25 clients run concurrently through one CallmuxListener (${cell.label})`, { timeout: 20_000 }, async () => {
    const httpDownstream =
      cell.kind === "http-modern"
        ? await startModernHttpDownstream()
        : cell.kind === "http-legacy"
          ? await startLegacyHttpDownstream()
          : undefined;

    const serverConfig: ServerConfig =
      cell.kind === "http-modern" || cell.kind === "http-legacy"
        ? { url: httpDownstream!.url, transport: "streamable-http" }
        : cell.kind === "stdio-modern"
          ? { command: process.execPath, args: [MODERN_FIXTURE_PATH], cwdMode: "global" }
          : {
              command: process.execPath,
              args: [LEGACY_FIXTURE_PATH],
              cwdMode: "global",
              env: { FAKE_MCP_TOOLS: JSON.stringify([{ name: "echo", description: "Echo input" }]) },
            };

    const config: CallmuxConfig = { servers: { svc: serverConfig } };
    const upstream = new UpstreamManager();
    const cache = new CallCache(0, undefined, {}, 100);
    let listener: CallmuxListener | undefined;
    const modernWire: WireRecord[] = [];
    const legacyWire: WireRecord[] = [];
    const modernClient = new V2Client(
      { name: "modern-client", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    const legacyClient = new LegacyV1Client(
      { name: "legacy-client", version: "1.0.0" },
      { capabilities: {} }
    );

    try {
      await upstream.connect(config.servers, { strictStartup: true });
      const info = upstream.getServerInfo("svc");
      assert.equal(info?.protocolEra, cell.expectedEra);
      assert.equal(info?.protocolVersion, cell.expectedVersion);

      listener = new CallmuxListener({
        port: 0,
        host: "127.0.0.1",
        config,
        upstream,
        cache,
        allTools: [],
        maxConcurrency: 10,
      });
      await listener.start();
      const mcpUrl = new URL(listenerUrl(listener));

      const modernFetch = createInspectingFetch(modernWire);
      const legacyFetch = createInspectingFetch(legacyWire);
      await Promise.all([
        modernClient.connect(
          new V2StreamableHTTPClientTransport(mcpUrl, {
            fetch: modernFetch,
          })
        ),
        legacyClient.connect(
          new LegacyV1StreamableHTTPClientTransport(mcpUrl, {
            fetch: legacyFetch,
          })
        ),
      ]);

      assert.equal(modernClient.getProtocolEra(), "modern");
      assert.equal(modernClient.getNegotiatedProtocolVersion(), "2026-07-28");

      const [
        modernTools,
        legacyTools,
        modernDirect,
        legacyDirect,
        modernViaCall,
        legacyViaParallel,
      ] = await Promise.all([
        modernClient.listTools(),
        legacyClient.listTools(),
        modernClient.callTool({ name: "echo", arguments: { value: "from-modern" } }),
        legacyClient.callTool({ name: "echo", arguments: { value: "from-legacy" } }),
        modernClient.callTool({
          name: "callmux_call",
          arguments: { tool: "echo", arguments: { value: "via-meta" } },
        }),
        legacyClient.callTool({
          name: "callmux_parallel",
          arguments: { calls: [{ tool: "echo", arguments: { value: "via-parallel" } }] },
        }),
      ]);

      assert.ok(modernTools.tools.some((t) => t.name === "echo"));
      assert.ok(modernTools.tools.some((t) => t.name === "callmux_call"));
      assert.ok(legacyTools.tools.some((t) => t.name === "echo"));
      assert.ok(legacyTools.tools.some((t) => t.name === "callmux_call"));

      assert.notEqual(modernDirect.isError, true);
      assert.notEqual(legacyDirect.isError, true);
      assert.notEqual(modernViaCall.isError, true);
      assert.notEqual(legacyViaParallel.isError, true);

      // Client A wire invariants: no initialize, no Mcp-Session-Id, compliant cache hints on discover & tools/list
      assert.ok(!modernWire.some((r) => r.method === "initialize"));
      assert.ok(modernWire.every((r) => r.responseSessionId === null));
      const discoverRec = modernWire.find((r) => r.method === "server/discover");
      const modernListRec = modernWire.find((r) => r.method === "tools/list");
      assert.ok(discoverRec?.responseBody && typeof discoverRec.responseBody === "object");
      const discoverResult = (discoverRec.responseBody as { result?: Record<string, unknown> }).result;
      assert.equal(discoverResult?.ttlMs, 0);
      assert.equal(discoverResult?.cacheScope, "private");
      const modernListResult = (modernListRec?.responseBody as { result?: Record<string, unknown> })?.result;
      assert.equal(modernListResult?.ttlMs, 0);
      assert.equal(modernListResult?.cacheScope, "private");

      // Client B wire invariants: initialize + Mcp-Session-Id, 2025-11-25, no 2026-07-28 cache hint leakage
      const initRec = legacyWire.find((r) => r.method === "initialize");
      assert.ok(initRec?.responseSessionId, "legacy client must receive Mcp-Session-Id");
      const initResult = (initRec?.responseBody as { result?: { protocolVersion?: string } })?.result;
      assert.equal(initResult?.protocolVersion, "2025-11-25");
      const legacyListRec = legacyWire.find((r) => r.method === "tools/list");
      const legacyListResult = (legacyListRec?.responseBody as { result?: Record<string, unknown> })?.result;
      assert.equal(legacyListResult?.ttlMs, undefined);
      assert.equal(legacyListResult?.cacheScope, undefined);
    } finally {
      await modernClient.close().catch(() => undefined);
      await legacyClient.close().catch(() => undefined);
      await listener?.close();
      await upstream.close();
      await httpDownstream?.close();
    }
  });
}

// ─── 2. Stdio Dual-Era Negotiation (CallmuxProxy + serveStdio) ──

test("CallmuxProxy serves 2026-07-28, 2025-11-25, and probe-then-fallback over stdio/in-memory", { timeout: 15_000 }, async () => {
  const downstream = await startModernHttpDownstream();
  const config: CallmuxConfig = {
    servers: { svc: { url: downstream.url, transport: "streamable-http" } },
  };
  const modernProxy = new CallmuxProxy(config);
  const legacyProxy = new CallmuxProxy(config);
  const fallbackProxy = new CallmuxProxy(config);

  const modernClient = new V2Client(
    { name: "stdio-modern", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } }
  );
  const legacyClient = new LegacyV1Client(
    { name: "stdio-legacy", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    const [mClientTransport, mServerTransport] = V2InMemoryTransport.createLinkedPair();
    await modernProxy.start(mServerTransport);
    await modernClient.connect(mClientTransport);
    assert.equal(modernClient.getProtocolEra(), "modern");
    assert.equal(modernClient.getNegotiatedProtocolVersion(), "2026-07-28");
    const mTools = await modernClient.listTools();
    assert.ok(mTools.tools.some((t) => t.name === "echo"));
    const mRes = await modernClient.callTool({ name: "echo", arguments: { value: "stdio-m" } });
    assert.notEqual(mRes.isError, true);
    assert.match(JSON.stringify(mRes.content), /stdio-m/);

    const [lClientTransport, lServerTransport] = LegacyV1InMemoryTransport.createLinkedPair();
    await legacyProxy.start(lServerTransport as unknown as Parameters<CallmuxProxy["start"]>[0]);
    await legacyClient.connect(lClientTransport);
    const lTools = await legacyClient.listTools();
    assert.ok(lTools.tools.some((t) => t.name === "echo"));
    const lRes = await legacyClient.callTool({ name: "echo", arguments: { value: "stdio-l" } });
    assert.notEqual(lRes.isError, true);
    assert.match(JSON.stringify(lRes.content), /stdio-l/);

    // Probe-then-fallback: send 2026-07-28 server/discover then claim-less initialize on same pipe
    const [fClientTransport, fServerTransport] = V2InMemoryTransport.createLinkedPair();
    await fallbackProxy.start(fServerTransport);
    const received: Array<{ id?: unknown; result?: Record<string, unknown>; error?: unknown }> = [];
    const waiters: Array<() => void> = [];
    fClientTransport.onmessage = (msg) => {
      received.push(msg as { id?: unknown; result?: Record<string, unknown>; error?: unknown });
      while (waiters.length > 0) waiters.shift()!();
    };
    await fClientTransport.start();
    const waitForCount = async (n: number) => {
      while (received.length < n) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };

    await fClientTransport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "probe-fallback", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    await waitForCount(1);
    assert.equal(received[0].id, 1);
    assert.ok(Array.isArray(received[0].result?.supportedVersions));

    // Now fall back to legacy initialize on the same transport
    await fClientTransport.send({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "probe-fallback", version: "1.0.0" },
      },
    });
    await waitForCount(2);
    assert.equal(received[1].id, 2);
    assert.equal(received[1].result?.protocolVersion, "2025-11-25");

    await fClientTransport.send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    await fClientTransport.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    await waitForCount(3);
    assert.equal(received[2].id, 3);
    assert.ok(Array.isArray(received[2].result?.tools));
    await fClientTransport.close();
  } finally {
    await modernClient.close().catch(() => undefined);
    await legacyClient.close().catch(() => undefined);
    await modernProxy.close();
    await legacyProxy.close();
    await fallbackProxy.close();
    await downstream.close();
  }
});

// ─── 3. Stateless HTTP Contract & Per-Request Context ───────────

test("stateless 2026-07-28 requests work without discover/session and enforce cwd, forwardHeaders, auth/RBAC, body limits, abort, no listRoots, and -32022", { timeout: 20_000 }, async () => {
  const dirA = await mkdtemp(join(tmpdir(), "callmux-2026-cwd-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "callmux-2026-cwd-b-"));
  let downstreamAbortedResolve: (() => void) | undefined;
  const downstreamAborted = new Promise<void>((resolve) => {
    downstreamAbortedResolve = resolve;
  });
  let downstreamStartedResolve: (() => void) | undefined;
  const downstreamStarted = new Promise<void>((resolve) => {
    downstreamStartedResolve = resolve;
  });

  const httpDownstream = await startModernHttpDownstream({
    onCall: async (name, args, req, signal) => {
      if (name === "echo" && args?.value === "hang") {
        downstreamStartedResolve?.();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            downstreamAbortedResolve?.();
            resolve();
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              downstreamAbortedResolve?.();
              resolve();
            },
            { once: true }
          );
        });
        return { content: [{ type: "text", text: "aborted" }] };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              value: args?.value ?? "",
              tenant: req?.headers.get("x-tenant") ?? null,
            }),
          },
        ],
      };
    },
  });

  const adminToken = "tok-admin-2026";
  const readerToken = "tok-reader-2026";
  const config: CallmuxConfig = {
    servers: {
      stdioSvc: {
        command: process.execPath,
        args: [MODERN_FIXTURE_PATH],
        cwdMode: "session",
      },
      httpSvc: {
        url: httpDownstream.url,
        transport: "streamable-http",
        forwardHeaders: ["x-tenant"],
        requestBodyMaxBytes: 512,
      },
    },
    auth: {
      mode: "bearer",
      tokens: [
        { id: "admin", hash: hashBearerToken(adminToken) },
        { id: "reader", hash: hashBearerToken(readerToken) },
      ],
    },
    authorization: {
      defaultEffect: "deny",
      rules: [
        { id: "allow-admin", effect: "allow", principals: ["id:admin"], tools: ["*"] },
        { id: "allow-reader-stdio", effect: "allow", principals: ["id:reader"], tools: ["stdioSvc__echo"] },
      ],
    },
  };

  const upstream = new UpstreamManager();
  const cache = new CallCache(0, undefined, {}, 100);
  let listener: CallmuxListener | undefined;

  const modernEnvelope = (extraMeta?: Record<string, unknown>, capabilities: Record<string, unknown> = {}) => ({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "stateless-direct", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
    ...(extraMeta ?? {}),
  });

  try {
    await upstream.connect(config.servers, { strictStartup: true });
    listener = new CallmuxListener({
      port: 0,
      host: "127.0.0.1",
      config,
      upstream,
      cache,
      allTools: [],
      maxConcurrency: 10,
    });
    await listener.start();
    const url = listenerUrl(listener);

    // 3a. Unauthenticated modern request -> 401
    const unauthRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: modernEnvelope() },
      }),
    });
    assert.equal(unauthRes.status, 401);

    // 3b. Direct tools/list with bearer token without discover/initialize; creates 0 sessions
    const listRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${adminToken}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: { _meta: modernEnvelope() },
      }),
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("mcp-session-id"), null);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }>; ttlMs: number; cacheScope: string } };
    assert.ok(listBody.result.tools.some((t) => t.name === "stdioSvc__echo"));
    assert.equal(listBody.result.ttlMs, 0);
    assert.equal(listBody.result.cacheScope, "private");
    assert.equal(listener.getRuntimeDiagnostics().sessions.length, 0);

    // 3c. x-callmux-cwd header + roots capability advertised (must NOT call server.listRoots())
    const cwdHeaderRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${adminToken}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "stdioSvc__echo",
        "x-callmux-cwd": dirA,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "stdioSvc__echo",
          arguments: { value: "hdr-cwd" },
          _meta: modernEnvelope(undefined, { roots: {} }),
        },
      }),
    });
    assert.equal(cwdHeaderRes.status, 200);
    const cwdHeaderBody = (await cwdHeaderRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    assert.notEqual(cwdHeaderBody.result.isError, true);
    const cwdHeaderPayload = JSON.parse(cwdHeaderBody.result.content[0].text) as { cwd: string };
    assert.equal(cwdHeaderPayload.cwd, dirA);

    // 3d. _meta.callmux.cwd override on stateless 2026-07-28 request
    const cwdMetaRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${adminToken}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "stdioSvc__echo",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "stdioSvc__echo",
          arguments: { value: "meta-cwd" },
          _meta: modernEnvelope({ callmux: { cwd: dirB } }, { roots: {} }),
        },
      }),
    });
    assert.equal(cwdMetaRes.status, 200);
    const cwdMetaBody = (await cwdMetaRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    assert.notEqual(cwdMetaBody.result.isError, true);
    const cwdMetaPayload = JSON.parse(cwdMetaBody.result.content[0].text) as { cwd: string };
    assert.equal(cwdMetaPayload.cwd, dirB);

    // 3e. forwardHeaders per stateless request without bleed
    for (const tenant of ["tenant-alpha", "tenant-beta"]) {
      const fwdRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${adminToken}`,
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "httpSvc__echo",
          "x-tenant": tenant,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `fwd-${tenant}`,
          method: "tools/call",
          params: {
            name: "httpSvc__echo",
            arguments: { value: "ok" },
            _meta: modernEnvelope(),
          },
        }),
      });
      assert.equal(fwdRes.status, 200);
      const fwdBody = (await fwdRes.json()) as { result: { content: Array<{ text: string }> } };
      assert.equal(JSON.parse(fwdBody.result.content[0].text).tenant, tenant);
    }

    // 3f. RBAC authorization on modern path: reader denied httpSvc__echo, allowed stdioSvc__echo
    const deniedRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${readerToken}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "httpSvc__echo",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "httpSvc__echo",
          arguments: { value: "nope" },
          _meta: modernEnvelope(),
        },
      }),
    });
    assert.equal(deniedRes.status, 200);
    const deniedBody = (await deniedRes.json()) as {
      result: { isError: boolean; structuredContent: { error: { code: string } } };
    };
    assert.equal(deniedBody.result.isError, true);
    assert.equal(deniedBody.result.structuredContent.error.code, "authorization_denied");

    // 3g. Per-tool requestBodyMaxBytes -> 413 on modern path
    const tooLargeRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${adminToken}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "httpSvc__echo",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "httpSvc__echo",
          arguments: { value: "x".repeat(600) },
          _meta: modernEnvelope(),
        },
      }),
    });
    assert.equal(tooLargeRes.status, 413);

    // 3h. Unsupported modern protocol version returns -32022 from modern leg (not legacy 400 No valid session)
    const unsupportedRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${adminToken}`,
        "MCP-Protocol-Version": "2026-99-99",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-99-99",
            "io.modelcontextprotocol/clientInfo": { name: "future", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const unsupportedBody = (await unsupportedRes.json()) as { error?: { code?: number } };
    assert.equal(unsupportedBody.error?.code, -32022);

    // 3i. Client-disconnect abort propagation on stateless 2026-07-28 request
    const abortController = new AbortController();
    const pendingFetch = fetch(url, {
      method: "POST",
      signal: abortController.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${adminToken}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "httpSvc__echo",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "httpSvc__echo",
          arguments: { value: "hang" },
          _meta: modernEnvelope(),
        },
      }),
    });
    await downstreamStarted;
    abortController.abort();
    await pendingFetch.catch(() => undefined);
    await downstreamAborted;

    // Confirm zero legacy sessions were created by any stateless request
    assert.equal(listener.getRuntimeDiagnostics().activeSessions, 0);
    assert.equal(listener.getRuntimeDiagnostics().sessions.length, 0);
  } finally {
    await listener?.close();
    await upstream.close();
    await httpDownstream.close();
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

// ─── 4. Downstream Negotiation, Slow Modern Stdio, PriorDiscovery, SSE Fallback, structuredContent Projection ───

test("slow-starting modern stdio downstream is classified modern under separate probe timeout and logged", { timeout: 20_000 }, async () => {
  const upstream = new UpstreamManager();
  const stderrChunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;

  try {
    await upstream.connect(
      {
        slowModern: {
          command: process.execPath,
          args: [MODERN_FIXTURE_PATH],
          cwdMode: "global",
          env: {
            MODERN_MCP_START_DELAY_MS: "250",
            MODERN_MCP_NAME: "slow-modern",
          },
        },
      },
      {
        strictStartup: true,
        connectTimeoutMs: 10_000,
        protocolProbeTimeoutMs: 5_000,
      }
    );
    const info = upstream.getServerInfo("slowModern");
    assert.equal(info?.protocolEra, "modern");
    assert.equal(info?.protocolVersion, "2026-07-28");
    const stderr = stderrChunks.join("");
    assert.match(stderr, /Connected to "slowModern" \[modern 2026-07-28\]/);
  } finally {
    process.stderr.write = origWrite;
    await upstream.close();
  }
});

test("PriorDiscovery caches stdio era so session-scoped CWD spawns once per CWD instead of double-spawning", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "callmux-prior-"));
  const dirA = await mkdtemp(join(tmpdir(), "callmux-prior-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "callmux-prior-b-"));
  const spawnLog = join(dir, "spawns.log");
  const upstream = new UpstreamManager();

  try {
    await upstream.connect(
      {
        scoped: {
          command: process.execPath,
          args: [MODERN_FIXTURE_PATH],
          cwdMode: "session",
          env: { MODERN_MCP_SPAWN_LOG: spawnLog },
        },
      },
      { strictStartup: true }
    );
    assert.equal(upstream.getServerInfo("scoped")?.protocolEra, "modern");
    const afterInitial = (await readFile(spawnLog, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(afterInitial.length, 2, "initial auto-negotiation spawns 1 probe sibling + 1 catalog child");

    const resA = await upstream.callTool("echo", { value: "a" }, "scoped", { cwd: dirA });
    assert.notEqual(resA.isError, true);
    const afterA = (await readFile(spawnLog, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(afterA.length, 3, "first scoped cwd reuses PriorDiscovery (1 spawn, not 2)");

    const resB = await upstream.callTool("echo", { value: "b" }, "scoped", { cwd: dirB });
    assert.notEqual(resB.isError, true);
    const afterB = (await readFile(spawnLog, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(afterB.length, 4, "second scoped cwd reuses PriorDiscovery (1 spawn, not 2)");
  } finally {
    await upstream.close();
    await rm(dir, { recursive: true, force: true });
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("connectWithFallback falls back to SSE on SSE-only server and refuses SSE fallback on 401 auth rejection", { timeout: 15_000 }, async () => {
  // Part A: SSE-only legacy downstream
  const sseTransports = new Map<string, LegacyV1SSEServerTransport>();
  const sseServers: LegacyV1Server[] = [];
  const sseHttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/sse") {
      const server = new LegacyV1Server(
        { name: "sse-only", version: "1.0.0" },
        { capabilities: { tools: {} } }
      );
      server.setRequestHandler(LegacyV1ListToolsRequestSchema, async () => ({
        tools: [{ name: "ping_sse", inputSchema: { type: "object" } }],
      }));
      server.setRequestHandler(LegacyV1CallToolRequestSchema, async () => ({
        content: [{ type: "text", text: "from-sse" }],
      }));
      const transport = new LegacyV1SSEServerTransport("/messages", res);
      sseTransports.set(transport.sessionId, transport);
      sseServers.push(server);
      await server.connect(transport);
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      const sid = url.searchParams.get("sessionId") ?? "";
      const transport = sseTransports.get(sid);
      if (transport) {
        await transport.handlePostMessage(req, res);
        return;
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => sseHttpServer.listen(0, "127.0.0.1", resolve));
  const ssePort = (sseHttpServer.address() as AddressInfo).port;

  // Part B: 401 server tracking whether GET /sse fallback was attempted
  let getRequests = 0;
  const authRejectServer = createServer((req, res) => {
    if (req.method === "GET") getRequests++;
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });
  await new Promise<void>((resolve) => authRejectServer.listen(0, "127.0.0.1", resolve));
  const authPort = (authRejectServer.address() as AddressInfo).port;

  const upstreamSse = new UpstreamManager();
  const upstreamAuth = new UpstreamManager();

  try {
    await upstreamSse.connect(
      { sseOnly: { url: `http://127.0.0.1:${ssePort}/sse` } },
      { strictStartup: true }
    );
    const sseInfo = upstreamSse.getServerInfo("sseOnly");
    assert.equal(sseInfo?.transport, "sse");
    assert.equal(sseInfo?.protocolEra, "legacy");
    const callRes = await upstreamSse.callTool("ping_sse", {});
    assert.notEqual(callRes.isError, true);

    await assert.rejects(
      upstreamAuth.connect(
        { authOnly: { url: `http://127.0.0.1:${authPort}/mcp` } },
        { strictStartup: true }
      )
    );
    assert.equal(getRequests, 0, "401 must not fall back to SSE GET");
  } finally {
    await upstreamSse.close();
    await upstreamAuth.close();
    for (const s of sseServers) await s.close().catch(() => undefined);
    await new Promise<void>((resolve) => sseHttpServer.close(() => resolve()));
    await new Promise<void>((resolve) => authRejectServer.close(() => resolve()));
  }
});

test("non-object structuredContent from 2026-07-28 downstream projects safely to 2025-11-25 client and stays raw for 2026-07-28 client", { timeout: 15_000 }, async () => {
  const downstream = await startModernHttpDownstream({ arrayTool: true });
  const config: CallmuxConfig = {
    servers: { svc: { url: downstream.url, transport: "streamable-http" } },
    responseShield: { enabled: false },
  };
  const upstream = new UpstreamManager();
  const cache = new CallCache(0, undefined, {}, 100);
  let listener: CallmuxListener | undefined;
  const modernClient = new V2Client(
    { name: "modern-proj", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } }
  );
  const legacyClient = new LegacyV1Client(
    { name: "legacy-proj", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await upstream.connect(config.servers, { strictStartup: true });
    listener = new CallmuxListener({
      port: 0,
      host: "127.0.0.1",
      config,
      upstream,
      cache,
      allTools: [],
      maxConcurrency: 10,
    });
    await listener.start();
    const mcpUrl = new URL(listenerUrl(listener));

    await modernClient.connect(new V2StreamableHTTPClientTransport(mcpUrl));
    await legacyClient.connect(new LegacyV1StreamableHTTPClientTransport(mcpUrl));

    // Legacy client lists tools first so v1 SDK registers outputSchema validator
    await legacyClient.listTools();
    await modernClient.listTools();

    const modernResult = await modernClient.callTool({ name: "array_result", arguments: {} });
    assert.deepEqual(modernResult.structuredContent, [1, 2, 3]);

    const legacyResult = await legacyClient.callTool({ name: "array_result", arguments: {} });
    assert.deepEqual(legacyResult.structuredContent, { result: [1, 2, 3] });
  } finally {
    await modernClient.close().catch(() => undefined);
    await legacyClient.close().catch(() => undefined);
    await listener?.close();
    await upstream.close();
    await downstream.close();
  }
});

// ─── 5. Subscriptions Scope Guard (Thin Slice) ──────────────────

test("thin slice does not advertise tools.listChanged on 2026-07-28, narrows subscriptions/listen honoredFilter to {}, and keeps 2025-11-25 list_changed working", { timeout: 15_000 }, async () => {
  const downstream = await startLegacyHttpDownstream();
  const config: CallmuxConfig = {
    servers: { svc: { url: downstream.url, transport: "streamable-http" } },
  };
  const upstream = new UpstreamManager();
  const cache = new CallCache(0, undefined, {}, 100);
  let listener: CallmuxListener | undefined;
  const modernClient = new V2Client(
    { name: "modern-sub-guard", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } }
  );
  const legacyClient = new LegacyV1Client(
    { name: "legacy-sub-keep", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await upstream.connect(config.servers, { strictStartup: true });
    listener = new CallmuxListener({
      port: 0,
      host: "127.0.0.1",
      config,
      upstream,
      cache,
      allTools: [],
      maxConcurrency: 10,
    });
    await listener.start();
    const mcpUrl = new URL(listenerUrl(listener));

    await modernClient.connect(new V2StreamableHTTPClientTransport(mcpUrl));
    const discover = modernClient.getDiscoverResult();
    assert.ok(discover, "modern client must have DiscoverResult");
    assert.notEqual(discover.capabilities?.tools?.listChanged, true);

    // Issue subscriptions/listen requesting toolsListChanged: true and verify honoredFilter is {}
    const sub = await modernClient.listen({ toolsListChanged: true });
    try {
      assert.deepEqual(sub.honoredFilter, {});
    } finally {
      await sub.close();
    }

    // Legacy 2025-11-25 session keeps listChanged: true and receives notifications/tools/list_changed
    let legacyNotifiedResolve: (() => void) | undefined;
    const legacyNotified = new Promise<void>((resolve) => {
      legacyNotifiedResolve = resolve;
    });
    legacyClient.setNotificationHandler(LegacyV1ToolListChangedNotificationSchema, async () => {
      legacyNotifiedResolve?.();
    });
    await legacyClient.connect(new LegacyV1StreamableHTTPClientTransport(mcpUrl));
    assert.equal(legacyClient.getServerCapabilities()?.tools?.listChanged, true);

    await downstream.notifyToolsChanged();
    await legacyNotified;
  } finally {
    await modernClient.close().catch(() => undefined);
    await legacyClient.close().catch(() => undefined);
    await listener?.close();
    await upstream.close();
    await downstream.close();
  }
});
