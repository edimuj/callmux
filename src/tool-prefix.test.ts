import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { CallmuxProxy } from "./proxy.js";
import { CallmuxListener } from "./listener.js";
import { configFromArgs, loadConfig } from "./config.js";
import {
  DEFAULT_TOOL_PREFIX,
  META_TOOL_OPERATIONS,
  buildMetaTools,
  inferToolPrefixFromToolList,
  metaToolName,
  validateToolPrefix,
} from "./meta-tools.js";
import { renderAgentInstructions } from "./instructions.js";
import { deriveBridgeCallOptions } from "./bridge.js";
import { runListenerDoctor } from "./doctor.js";
import { hashBearerToken } from "./auth.js";
import type { CallmuxConfig, StdioServerConfig } from "./types.js";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL("./bin/callmux.js", import.meta.url));

function createInMemoryDownstream(
  name: string,
  tools: Tool[],
  onCall: (toolName: string, args: Record<string, unknown> | undefined) => CallToolResult
) {
  const server = new Server({ name, version: "1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    onCall(request.params.name, request.params.arguments)
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  return { server, clientTransport, serverTransport };
}

function attachInMemoryDownstreams(
  proxy: CallmuxProxy,
  transports: Record<string, InMemoryTransport>
): void {
  const upstream = proxy.getUpstream() as unknown as {
    createStdioTransport: (config: StdioServerConfig) => Promise<InMemoryTransport>;
  };
  upstream.createStdioTransport = async (config) => {
    const transport = transports[config.command];
    if (!transport) throw new Error(`unexpected command ${config.command}`);
    return transport;
  };
}

test("validateToolPrefix accepts valid MCP tool prefixes and rejects invalid ones", () => {
  for (const valid of ["callmux", "acme", "my_org", "my-app", "a1", "Org_2-beta"]) {
    assert.equal(validateToolPrefix(valid), valid);
  }

  assert.throws(() => validateToolPrefix(123), /must be a string/);
  assert.throws(() => validateToolPrefix(""), /must be a non-empty string/);
  assert.throws(() => validateToolPrefix("a".repeat(49)), /at most 48 characters/);
  assert.throws(() => validateToolPrefix("acme_"), /must not end with "_" or contain "__"/);
  assert.throws(() => validateToolPrefix("my__org"), /must not end with "_" or contain "__"/);
  assert.throws(() => validateToolPrefix("_acme"), /must start with an ASCII letter or digit/);
  assert.throws(() => validateToolPrefix("-acme"), /must start with an ASCII letter or digit/);
  assert.throws(() => validateToolPrefix("acme.tools"), /contain only ASCII letters, digits, underscores, and hyphens/);
  assert.throws(() => validateToolPrefix("acme tools"), /contain only ASCII letters, digits, underscores, and hyphens/);
  assert.throws(() => validateToolPrefix("acme/tools"), /contain only ASCII letters, digits, underscores, and hyphens/);
});

test("loadConfig and configFromArgs parse and validate toolPrefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "callmux-tool-prefix-"));
  try {
    const nativePath = join(dir, "native.json");
    await writeFile(
      nativePath,
      JSON.stringify({
        toolPrefix: "acme",
        metaOnly: true,
        servers: { svc: { command: "node", args: ["server.js"] } },
      })
    );
    const nativeConfig = await loadConfig(nativePath);
    assert.equal(nativeConfig.toolPrefix, "acme");

    const mcpPath = join(dir, "mcp.json");
    await writeFile(
      mcpPath,
      JSON.stringify({
        toolPrefix: "acme-mcp",
        mcpServers: { svc: { command: "node", args: ["server.js"] } },
      })
    );
    const mcpConfig = await loadConfig(mcpPath);
    assert.equal(mcpConfig.toolPrefix, "acme-mcp");

    const invalidPath = join(dir, "invalid.json");
    await writeFile(
      invalidPath,
      JSON.stringify({
        toolPrefix: "acme_",
        servers: { svc: { command: "node", args: ["server.js"] } },
      })
    );
    await assert.rejects(loadConfig(invalidPath), /toolPrefix must not end with "_"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const stdioConfig = configFromArgs(["--tool-prefix", "acme", "--meta-only", "--", "node", "server.js"]);
  assert.equal(stdioConfig.toolPrefix, "acme");
  assert.equal(stdioConfig.metaOnly, true);

  const urlConfig = configFromArgs(["--tool-prefix", "acme_io", "--url", "https://mcp.example.com/mcp"]);
  assert.equal(urlConfig.toolPrefix, "acme_io");

  assert.throws(
    () => configFromArgs(["--tool-prefix", "bad.prefix", "--", "node", "server.js"]),
    /--tool-prefix/
  );
});

test("meta-only mode with custom toolPrefix exposes prefixed meta-tools, no callmux_* names, and prefixed hints/status", async () => {
  const manyTools: Tool[] = Array.from({ length: 28 }, (_, index) => ({
    name: index === 0 ? "list_records" : `tool_${index}`,
    description: `Downstream tool ${index}`,
    inputSchema: { type: "object", properties: { mode: { type: "string" } } },
  }));

  const downstream = createInMemoryDownstream("svc", manyTools, (toolName, args) => {
    if (toolName === "list_records" && args?.mode === "large") {
      const items = Array.from({ length: 120 }, (_, i) => ({
        id: i + 1,
        name: `record-${i + 1}`,
        body: "x".repeat(200),
      }));
      return { content: [{ type: "text", text: JSON.stringify(items) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: toolName, args }) }] };
  });
  await downstream.server.connect(downstream.serverTransport);

  const proxy = new CallmuxProxy({
    toolPrefix: "acme",
    metaOnly: true,
    responseShield: { maxResultBytes: 4096, maxArrayItems: 5 },
    servers: { svc: { command: "svc" } },
  });
  attachInMemoryDownstreams(proxy, { svc: downstream.clientTransport });

  const client = new Client({ name: "prefix-test", version: "1.0" }, { capabilities: {} });
  const [clientTransport, proxyTransport] = InMemoryTransport.createLinkedPair();

  try {
    await proxy.start(proxyTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    const expectedMetaNames = META_TOOL_OPERATIONS.map((op) => `acme_${op}`);
    assert.deepEqual([...names].sort(), [...expectedMetaNames].sort());
    assert.ok(!names.some((name) => name.startsWith("callmux_")));

    // Tool descriptions use configured prefix instead of callmux_*
    const acmeCallTool = listed.tools.find((tool) => tool.name === "acme_call");
    const acmeGetResultTool = listed.tools.find((tool) => tool.name === "acme_get_result");
    assert.match(acmeCallTool?.description ?? "", /acme_search_tools/);
    assert.match(acmeCallTool?.description ?? "", /acme_get_result/);
    assert.doesNotMatch(acmeCallTool?.description ?? "", /callmux_/);
    assert.match(acmeGetResultTool?.description ?? "", /acme_call/);
    assert.match(acmeGetResultTool?.description ?? "", /acme_get_result/);
    assert.doesNotMatch(acmeGetResultTool?.description ?? "", /callmux_/);

    // Search via acme_search_tools
    const searchResult = await client.callTool({
      name: "acme_search_tools",
      arguments: { query: "list_records" },
    }) as CallToolResult;
    const searchPayload = searchResult.structuredContent as { results: Array<{ tool: string }> };
    assert.ok(searchPayload.results.some((entry) => entry.tool === "list_records"));

    // Status via acme_status emits toolPrefix and acme_* recommendations
    const statusResult = await client.callTool({
      name: "acme_status",
      arguments: {},
    }) as CallToolResult;
    const statusPayload = statusResult.structuredContent as {
      mode: string;
      toolPrefix: string;
      recommendations: Array<{ use: string }>;
    };
    assert.equal(statusPayload.mode, "meta-only");
    assert.equal(statusPayload.toolPrefix, "acme");
    const recommendedTools = statusPayload.recommendations.map((rec) => rec.use);
    assert.ok(recommendedTools.includes("acme_search_tools"));
    assert.ok(recommendedTools.includes("acme_call"));
    assert.ok(recommendedTools.includes("acme_get_result"));
    assert.ok(recommendedTools.includes("acme_parallel"));
    assert.ok(recommendedTools.includes("acme_batch"));
    assert.ok(recommendedTools.includes("acme_pipeline"));
    assert.ok(recommendedTools.includes("acme_dry_run"));
    assert.ok(!recommendedTools.some((use) => use.includes("callmux_")));

    // Old callmux_status name is not handled as a meta-tool
    const oldStatus = await client.callTool({
      name: "callmux_status",
      arguments: {},
    }) as CallToolResult;
    assert.equal(oldStatus.isError, true);

    // Structured tool_not_found error hint uses acme_search_tools
    const missingTool = await client.callTool({
      name: "acme_call",
      arguments: { tool: "does_not_exist" },
    }) as CallToolResult;
    assert.equal(missingTool.isError, true);
    const missingErr = (missingTool.structuredContent as { error: { code: string; details: { hint?: string } } }).error;
    assert.equal(missingErr.code, "tool_not_found");
    assert.match(missingErr.details.hint ?? "", /acme_search_tools/);
    assert.doesNotMatch(missingErr.details.hint ?? "", /callmux_/);

    // Shielded response keeps _callmux envelope key stable while emitting acme_* tool names
    const shielded = await client.callTool({
      name: "acme_call",
      arguments: { tool: "list_records", arguments: { mode: "large" } },
    }) as CallToolResult;
    const shieldedPayload = shielded.structuredContent as {
      _callmux: {
        truncated: boolean;
        ref: string;
        message: string;
        retrieval: {
          tool: string;
          arguments: Record<string, unknown>;
          viaCallmuxCall: {
            tool: string;
            arguments: { tool: string; arguments: Record<string, unknown> };
          };
        };
      };
    };
    assert.equal(shieldedPayload._callmux.truncated, true);
    assert.equal(shieldedPayload._callmux.retrieval.tool, "acme_get_result");
    assert.equal(shieldedPayload._callmux.retrieval.viaCallmuxCall.tool, "acme_call");
    assert.equal(shieldedPayload._callmux.retrieval.viaCallmuxCall.arguments.tool, "acme_get_result");
    assert.match(shieldedPayload._callmux.message, /acme_get_result/);
    assert.match(shieldedPayload._callmux.message, /acme_call/);
    assert.doesNotMatch(shieldedPayload._callmux.message, /callmux_get_result|callmux_call/);

    // Direct retrieval via acme_get_result
    const pageDirect = await client.callTool({
      name: shieldedPayload._callmux.retrieval.tool,
      arguments: shieldedPayload._callmux.retrieval.arguments,
    }) as CallToolResult;
    assert.notEqual(pageDirect.isError, true);
    assert.equal((pageDirect.structuredContent as { total: number }).total, 120);

    // Fallback retrieval via acme_call + viaCallmuxCall.arguments
    const pageViaCall = await client.callTool({
      name: shieldedPayload._callmux.retrieval.viaCallmuxCall.tool,
      arguments: shieldedPayload._callmux.retrieval.viaCallmuxCall.arguments,
    }) as CallToolResult;
    assert.notEqual(pageViaCall.isError, true);
    assert.equal((pageViaCall.structuredContent as { total: number }).total, 120);

    // Brief fan-out retrieval hints also use acme_* names
    const briefBatch = await client.callTool({
      name: "acme_batch",
      arguments: {
        tool: "list_records",
        items: [{ id: 1 }, { id: 2 }],
        detail: "brief",
      },
    }) as CallToolResult;
    const briefPayload = briefBatch.structuredContent as {
      full: {
        retrieval: {
          tool: string;
          arguments: Record<string, unknown>;
          viaCallmuxCall: { tool: string; arguments: { tool: string; arguments: Record<string, unknown> } };
        };
      };
    };
    assert.equal(briefPayload.full.retrieval.tool, "acme_get_result");
    assert.equal(briefPayload.full.retrieval.viaCallmuxCall.tool, "acme_call");
    assert.equal(briefPayload.full.retrieval.viaCallmuxCall.arguments.tool, "acme_get_result");

    const briefFullPage = await client.callTool({
      name: briefPayload.full.retrieval.viaCallmuxCall.tool,
      arguments: briefPayload.full.retrieval.viaCallmuxCall.arguments,
    }) as CallToolResult;
    assert.notEqual(briefFullPage.isError, true);
    assert.equal((briefFullPage.structuredContent as { total: number }).total, 2);
  } finally {
    await client.close();
    await proxy.close();
    await downstream.server.close();
  }
});

test("compactMetaTools lists only prefixed search, describe and call and routes the discovered tool", async () => {
  const dir = await mkdtemp(join(tmpdir(), "callmux-compact-"));
  const inputSchema = { type: "object" as const, properties: { id: { type: "integer" } }, required: ["id"] };
  const downstream = createInMemoryDownstream("svc", [
    { name: "lookup", description: "Look up a record", inputSchema },
  ], (name, args) => ({ content: [{ type: "text", text: `${name}:${args?.id}` }] }));
  const client = new Client({ name: "compact-test", version: "1.0" });
  let proxy: CallmuxProxy | undefined;
  try {
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({
      compactMetaTools: true,
      toolPrefix: "acme",
      servers: { svc: { command: "svc" } },
    }));
    proxy = new CallmuxProxy(await loadConfig(path));
    await downstream.server.connect(downstream.serverTransport);
    attachInMemoryDownstreams(proxy, { svc: downstream.clientTransport });
    const [clientTransport, proxyTransport] = InMemoryTransport.createLinkedPair();
    await proxy.start(proxyTransport);
    await client.connect(clientTransport);

    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(),
      ["acme_call", "acme_describe_tool", "acme_search_tools"]);
    const found = await client.callTool({ name: "acme_search_tools", arguments: { query: "lookup" } });
    const [{ tool }] = (found.structuredContent as { results: { tool: string }[] }).results;
    assert.equal(tool, "lookup");
    const described = await client.callTool({ name: "acme_describe_tool", arguments: { tool } }) as CallToolResult;
    assert.deepEqual(described.structuredContent?.inputSchema, inputSchema);
    assert.equal(described.structuredContent?.description, "Look up a record");
    const missing = await client.callTool({ name: "acme_describe_tool", arguments: { tool: "look" } });
    assert.equal(missing.isError, true);
    const called = await client.callTool({ name: "acme_call", arguments: { tool, arguments: { id: 42 } } });
    assert.deepEqual(called.content, [{ type: "text", text: "lookup:42" }]);
  } finally {
    await client.close();
    await proxy?.close();
    await downstream.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("standard mode with custom toolPrefix exposes downstream tools sharing the prefix alongside prefixed meta-tools", async () => {
  const downstream = createInMemoryDownstream(
    "svc",
    [
      { name: "acme_send_message", description: "Send a message", inputSchema: { type: "object" } },
      { name: "get_item", description: "Get an item", inputSchema: { type: "object" } },
    ],
    (toolName) => ({
      content: [{ type: "text", text: JSON.stringify({ routedToDownstream: toolName }) }],
    })
  );
  await downstream.server.connect(downstream.serverTransport);

  const proxy = new CallmuxProxy({
    toolPrefix: "acme",
    metaOnly: false,
    servers: { svc: { command: "svc" } },
  });
  attachInMemoryDownstreams(proxy, { svc: downstream.clientTransport });

  const client = new Client({ name: "standard-prefix-test", version: "1.0" }, { capabilities: {} });
  const [clientTransport, proxyTransport] = InMemoryTransport.createLinkedPair();

  try {
    await proxy.start(proxyTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.ok(names.includes("acme_send_message"));
    assert.ok(names.includes("get_item"));
    for (const op of META_TOOL_OPERATIONS) {
      assert.ok(names.includes(`acme_${op}`), `expected acme_${op} in tools/list`);
    }
    assert.ok(!names.some((name) => name.startsWith("callmux_")));

    // Downstream tool sharing the acme_ prefix routes downstream (not treated as meta-tool)
    const sent = await client.callTool({
      name: "acme_send_message",
      arguments: {},
    }) as CallToolResult;
    assert.notEqual(sent.isError, true);
    const text = (sent.content[0] as { type: "text"; text: string }).text;
    assert.deepEqual(JSON.parse(text), { routedToDownstream: "acme_send_message" });
  } finally {
    await client.close();
    await proxy.close();
    await downstream.server.close();
  }
});

test("downstream tool colliding with a prefixed meta-tool fails startup with a clear error", async () => {
  for (const metaOnly of [false, true]) {
    const downstream = createInMemoryDownstream(
      "svc",
      [
        { name: "acme_call", description: "Collides with meta-tool", inputSchema: { type: "object" } },
      ],
      () => ({ content: [{ type: "text", text: "ok" }] })
    );
    await downstream.server.connect(downstream.serverTransport);

    const proxy = new CallmuxProxy({
      toolPrefix: "acme",
      metaOnly,
      servers: { svc: { command: "svc" } },
    });
    attachInMemoryDownstreams(proxy, { svc: downstream.clientTransport });

    try {
      await assert.rejects(
        () => proxy.connectUpstreams(),
        /Meta-tool name collision with toolPrefix "acme":.*"acme_call".*server "svc"/
      );
    } finally {
      await proxy.close();
      await downstream.server.close();
    }
  }
});

test("multi-server prefix:\"\" collision fails startup while server-qualified name does not collide", async () => {
  // With prefix: "", svc's acme_status is exposed as acme_status -> collides!
  const d1 = createInMemoryDownstream(
    "svc",
    [{ name: "acme_status", inputSchema: { type: "object" } }],
    () => ({ content: [{ type: "text", text: "ok" }] })
  );
  const d2 = createInMemoryDownstream(
    "other",
    [{ name: "ping", inputSchema: { type: "object" } }],
    () => ({ content: [{ type: "text", text: "ok" }] })
  );
  await d1.server.connect(d1.serverTransport);
  await d2.server.connect(d2.serverTransport);

  const collidingProxy = new CallmuxProxy({
    toolPrefix: "acme",
    servers: {
      svc: { command: "svc", prefix: "" },
      other: { command: "other" },
    },
  });
  attachInMemoryDownstreams(collidingProxy, { svc: d1.clientTransport, other: d2.clientTransport });

  try {
    await assert.rejects(
      () => collidingProxy.connectUpstreams(),
      /Meta-tool name collision with toolPrefix "acme":.*"acme_status".*server "svc"/
    );
  } finally {
    await collidingProxy.close();
    await d1.server.close();
    await d2.server.close();
  }

  // Without prefix: "", svc's acme_status is exposed as svc__acme_status -> no collision!
  const q1 = createInMemoryDownstream(
    "svc",
    [{ name: "acme_status", inputSchema: { type: "object" } }],
    () => ({ content: [{ type: "text", text: "ok" }] })
  );
  const q2 = createInMemoryDownstream(
    "other",
    [{ name: "ping", inputSchema: { type: "object" } }],
    () => ({ content: [{ type: "text", text: "ok" }] })
  );
  await q1.server.connect(q1.serverTransport);
  await q2.server.connect(q2.serverTransport);

  const safeProxy = new CallmuxProxy({
    toolPrefix: "acme",
    servers: {
      svc: { command: "svc" },
      other: { command: "other" },
    },
  });
  attachInMemoryDownstreams(safeProxy, { svc: q1.clientTransport, other: q2.clientTransport });

  try {
    await safeProxy.connectUpstreams();
    const names = safeProxy.getTools().map((tool) => tool.name);
    assert.ok(names.includes("svc__acme_status"));
    assert.ok(names.includes("acme_status"));
  } finally {
    await safeProxy.close();
    await q1.server.close();
    await q2.server.close();
  }
});

test("listener, doctor, bridge timeout derivation, and instructions respect custom toolPrefix", async () => {
  const downstream = createInMemoryDownstream(
    "svc",
    [
      { name: "acme_send", description: "Downstream tool sharing prefix", inputSchema: { type: "object" } },
      { name: "big_list", description: "Large payload tool", inputSchema: { type: "object" } },
    ],
    (toolName) => {
      if (toolName === "big_list") {
        const items = Array.from({ length: 100 }, (_, i) => ({ id: i, body: "y".repeat(200) }));
        return { content: [{ type: "text", text: JSON.stringify(items) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ tool: toolName }) }] };
    }
  );
  await downstream.server.connect(downstream.serverTransport);

  const config: CallmuxConfig = {
    toolPrefix: "acme",
    dashboard: { enabled: true },
    responseShield: { maxResultBytes: 4096, maxArrayItems: 5 },
    servers: { svc: { command: "svc" } },
  };
  const proxy = new CallmuxProxy(config);
  attachInMemoryDownstreams(proxy, { svc: downstream.clientTransport });
  await proxy.connectUpstreams();

  const listener = new CallmuxListener({
    port: 0,
    host: "127.0.0.1",
    config,
    upstream: proxy.getUpstream(),
    cache: proxy.getCache(),
    responseStore: proxy.getResponseStore(),
    allTools: proxy.getTools(),
    maxConcurrency: proxy.getMaxConcurrency(),
  });
  await listener.start();

  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

  const client = new Client({ name: "listener-prefix-test", version: "1.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.ok(names.includes("acme_send"));
    assert.ok(names.includes("acme_call"));
    assert.ok(names.includes("acme_search_tools"));
    assert.ok(!names.some((name) => name.startsWith("callmux_")));

    // Bridge prefix inference from tools/list and timeout derivation
    assert.equal(inferToolPrefixFromToolList(listed.tools), "acme");
    assert.deepEqual(
      deriveBridgeCallOptions("acme_call", { timeoutMs: 25_000 }, undefined, "acme"),
      { timeout: 30_000 }
    );

    // Shielded call + fallback retrieval over HTTP listener
    const shielded = await client.callTool({
      name: "acme_call",
      arguments: { tool: "big_list", arguments: {} },
    }) as CallToolResult;
    const envelope = (shielded.structuredContent as {
      _callmux: {
        retrieval: {
          tool: string;
          viaCallmuxCall: { tool: string; arguments: Record<string, unknown> };
        };
      };
    })._callmux;
    assert.equal(envelope.retrieval.tool, "acme_get_result");
    assert.equal(envelope.retrieval.viaCallmuxCall.tool, "acme_call");

    const paged = await client.callTool({
      name: envelope.retrieval.viaCallmuxCall.tool,
      arguments: envelope.retrieval.viaCallmuxCall.arguments,
    }) as CallToolResult;
    assert.notEqual(paged.isError, true);
    assert.equal((paged.structuredContent as { total: number }).total, 100);

    // Calling downstream tool sharing prefix works and isn't treated as meta-tool
    const direct = await client.callTool({ name: "acme_send", arguments: {} }) as CallToolResult;
    assert.notEqual(direct.isError, true);
    assert.match((direct.content[0] as { type: "text"; text: string }).text, /"acme_send"/);

    // Dashboard event classification distinguishes prefixed meta-tools from downstream tools sharing the prefix
    const dashResponse = await fetch(`http://127.0.0.1:${address.port}/dashboard/data`);
    assert.equal(dashResponse.ok, true);
    const dashData = await dashResponse.json() as {
      events: Array<{ type: string; tool?: string; toolKind?: string; operation?: string }>;
    };
    const toolEvents = dashData.events.filter((event) => event.type === "tool_call");
    const metaEvent = toolEvents.find((event) => event.tool === "acme_call");
    const downstreamEvent = toolEvents.find((event) => event.tool === "acme_send");
    assert.equal(metaEvent?.toolKind, "callmux_meta");
    assert.equal(metaEvent?.operation, "call");
    assert.equal(downstreamEvent?.toolKind, "downstream");
    assert.equal(downstreamEvent?.operation, "direct");

    // Doctor against listener with custom toolPrefix succeeds
    const doctorReport = await runListenerDoctor({ url: mcpUrl, toolPrefix: "acme" });
    assert.equal(doctorReport.ok, true, doctorReport.issues.join("; "));
    assert.equal((doctorReport.status?.body as { toolPrefix?: string })?.toolPrefix, "acme");

    listener.applyRuntimeConfig({ ...config, compactMetaTools: true });
    const compact = await client.listTools();
    assert.deepEqual(compact.tools.map((tool) => tool.name).sort(),
      ["acme_call", "acme_describe_tool", "acme_search_tools"]);
    assert.equal(inferToolPrefixFromToolList(compact.tools), "acme");
    const described = await client.callTool({
      name: "acme_describe_tool", arguments: { server: "svc", tool: "acme_send" },
    }) as CallToolResult;
    assert.equal(described.structuredContent?.description, "Downstream tool sharing prefix");
  } finally {
    await client.close();
    await transport.close().catch(() => undefined);
    await listener.close();
    await proxy.close();
    await downstream.server.close();
  }

  // Instructions use configured prefix
  const instructions = renderAgentInstructions({ mode: "meta-only", toolPrefix: "acme" });
  assert.match(instructions, /`acme_search_tools`/);
  assert.match(instructions, /`acme_call`/);
  assert.match(instructions, /`acme_get_result`/);
  assert.match(instructions, /`_callmux\.retrieval`/);
  assert.doesNotMatch(instructions, /`callmux_/);
});

test("listener authorization enforces downstream rules through prefixed meta-tools", async () => {
  const downstream = createInMemoryDownstream(
    "svc",
    [
      { name: "read_item", inputSchema: { type: "object" } },
      { name: "delete_item", inputSchema: { type: "object" } },
    ],
    (toolName) => ({ content: [{ type: "text", text: JSON.stringify({ tool: toolName }) }] })
  );
  await downstream.server.connect(downstream.serverTransport);

  const token = "prefix-auth-secret-token";
  const config: CallmuxConfig = {
    toolPrefix: "acme",
    auth: {
      mode: "bearer",
      tokens: [{ id: "reader", hash: hashBearerToken(token) }],
    },
    authorization: {
      defaultEffect: "deny",
      rules: [
        { id: "allow-read", effect: "allow", tools: ["svc__read_item"] },
      ],
    },
    servers: { svc: { command: "svc" } },
  };
  const proxy = new CallmuxProxy(config);
  attachInMemoryDownstreams(proxy, { svc: downstream.clientTransport });
  await proxy.connectUpstreams();

  const listener = new CallmuxListener({
    port: 0,
    host: "127.0.0.1",
    config,
    upstream: proxy.getUpstream(),
    cache: proxy.getCache(),
    responseStore: proxy.getResponseStore(),
    allTools: proxy.getTools(),
    maxConcurrency: proxy.getMaxConcurrency(),
  });
  await listener.start();

  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

  const client = new Client({ name: "auth-prefix-test", version: "1.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });

  try {
    await client.connect(transport);

    const allowed = await client.callTool({
      name: "acme_call",
      arguments: { tool: "read_item", arguments: {} },
    }) as CallToolResult;
    assert.notEqual(allowed.isError, true);

    const denied = await client.callTool({
      name: "acme_call",
      arguments: { tool: "delete_item", arguments: {} },
    }) as CallToolResult;
    assert.equal(denied.isError, true);
    assert.equal(
      (denied.structuredContent as { error: { code: string } }).error.code,
      "authorization_denied"
    );
  } finally {
    await client.close();
    await transport.close().catch(() => undefined);
    await listener.close();
    await proxy.close();
    await downstream.server.close();
  }
});

test("CLI --tool-prefix flag works on instructions and rejects invalid values", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    CLI_ENTRY,
    "instructions",
    "--mode",
    "meta-only",
    "--tool-prefix",
    "acme",
  ]);
  assert.match(stdout, /`acme_search_tools`/);
  assert.match(stdout, /`acme_call`/);
  assert.doesNotMatch(stdout, /`callmux_/);

  await assert.rejects(
    execFileAsync(process.execPath, [
      CLI_ENTRY,
      "--tool-prefix",
      "bad.prefix",
      "--",
      process.execPath,
      "-e",
      "",
    ]),
    (error: unknown) => {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      return /--tool-prefix/.test(stderr);
    }
  );
});

test("default configuration keeps callmux_* tool names unchanged", () => {
  const defaultTools = buildMetaTools();
  assert.equal(defaultTools.length, META_TOOL_OPERATIONS.length);
  for (const op of META_TOOL_OPERATIONS) {
    assert.equal(metaToolName(op), `${DEFAULT_TOOL_PREFIX}_${op}`);
    assert.ok(defaultTools.some((tool) => tool.name === `callmux_${op}`));
  }
});

for (const direct of [false, true]) {
  test(direct
    ? "directTools lists and calls a single server by its key over stdio"
    : "default stdio discovery keeps bare single-server names and meta-tools", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "callmux-direct-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({
      ...(direct ? { directTools: true } : {}),
      servers: { docs: { command: "docs", prefix: "d" } },
    }));
    const proxy = new CallmuxProxy(await loadConfig(path));
    const downstream = createInMemoryDownstream("docs", [
      { name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
    ], (name, args) => ({ content: [{ type: "text", text: `${name}:${args?.query}` }] }));
    await downstream.server.connect(downstream.serverTransport);
    attachInMemoryDownstreams(proxy, { docs: downstream.clientTransport });
    const [clientTransport, proxyTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "direct-test", version: "1.0" });
    try {
      await proxy.start(proxyTransport);
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      const name = direct ? "docs__search" : "search";
      const expected = direct ? [name] : [name, ...META_TOOL_OPERATIONS.map(op => `callmux_${op}`)];
      assert.deepEqual(tools.map(tool => tool.name).sort(), expected.sort());
      assert.deepEqual(tools.find(tool => tool.name === name)?.inputSchema.required, ["query"]);
      const result = await client.callTool({ name, arguments: { query: "setup" } });
      assert.deepEqual(result.content, [{ type: "text", text: "search:setup" }]);
    } finally {
      await client.close();
      await proxy.close();
      await downstream.server.close();
    }
  });
}

test("directTools routes identical HTTP tool names by server key despite prefix overrides", async (t) => {
  const config: CallmuxConfig = {
    directTools: true,
    servers: {
      docs: { command: "docs", prefix: "wiki" },
      wiki: { command: "wiki", prefix: "" },
    },
  };
  const proxy = new CallmuxProxy(config);
  const transports: Record<string, InMemoryTransport> = {};
  for (const key of ["docs", "wiki"]) {
    const downstream = createInMemoryDownstream(key, [
      { name: "search", inputSchema: { type: "object" } },
    ], (name) => ({ content: [{ type: "text", text: `${key}:${name}` }] }));
    t.after(() => downstream.server.close());
    await downstream.server.connect(downstream.serverTransport);
    transports[key] = downstream.clientTransport;
  }
  attachInMemoryDownstreams(proxy, transports);
  await proxy.connectUpstreams();
  const listener = new CallmuxListener({
    port: 0, host: "127.0.0.1", config,
    upstream: proxy.getUpstream(),
    cache: proxy.getCache(),
    responseStore: proxy.getResponseStore(),
    allTools: proxy.getTools(),
    maxConcurrency: proxy.getMaxConcurrency(),
  });
  const client = new Client({ name: "direct-test", version: "1.0" });
  try {
    await listener.start();
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["docs__search", "wiki__search"]);
    for (const key of ["docs", "wiki"]) {
      const result = await client.callTool({ name: `${key}__search`, arguments: {} });
      assert.deepEqual(result.content, [{ type: "text", text: `${key}:search` }]);
    }
  } finally {
    await client.close();
    await listener.close();
    await proxy.close();
  }
});

test("directTools rejects incompatible meta-only discovery and non-boolean values", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "callmux-direct-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  const servers = { docs: { command: "docs" } };
  await writeFile(path, JSON.stringify({ servers, directTools: true, metaOnly: true }));
  await assert.rejects(loadConfig(path), /directTools and metaOnly/);
  await writeFile(path, JSON.stringify({ servers, directTools: "true" }));
  await assert.rejects(loadConfig(path), /directTools must be a boolean/);
});
