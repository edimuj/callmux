import assert from "node:assert/strict";
import test from "node:test";
import { ajvCacheSize, validateArguments, formatArgumentProblems } from "./argument-validation.js";
import { Client, InMemoryTransport } from "./mcp-sdk/client.js";
import { Server, setToolsCallHandler, setToolsListHandler } from "./mcp-sdk/server.js";
import { CallmuxProxy } from "./proxy.js";
import type { CallmuxConfig } from "./types.js";

const saveSchema = {
  type: "object" as const,
  properties: {
    name: { type: "string" },
    count: { type: "integer" },
    mode: { enum: ["fast", "slow"] },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["name"],
  additionalProperties: false,
};

test("validateArguments names the offending field and never echoes values", () => {
  const problems = validateArguments(saveSchema, {
    count: "secret-value",
    mode: "turbo",
    tags: ["a", 3],
    extra: true,
  });
  const text = formatArgumentProblems("save", problems);
  assert.match(text, /"name" is required/);
  assert.match(text, /"count" must be integer \(got string\)/);
  assert.deepEqual(
    problems.map((problem) => problem.field).sort(),
    ["count", "extra", "mode", "name", "tags.1"]
  );
  assert.doesNotMatch(text, /secret-value|turbo/);
  assert.doesNotMatch(text, /properties|additionalProperties/);
});

test("validateArguments accepts valid arguments and schemas it cannot compile", () => {
  assert.deepEqual(validateArguments(saveSchema, { name: "x", count: 2, mode: "fast" }), []);
  assert.deepEqual(validateArguments({ type: "object", properties: { a: { type: 7 } } }, { a: 1 }), []);
  assert.deepEqual(
    validateArguments({ $schema: "http://json-schema.org/draft-07/schema#", type: "object" }, {}),
    []
  );
  assert.deepEqual(validateArguments(undefined, { a: 1 }), []);
});

interface Harness {
  client: Client;
  calls: Array<Record<string, unknown> | undefined>;
}

async function connect(
  t: test.TestContext,
  config: Partial<CallmuxConfig> = {},
  serverConfig: Record<string, unknown> = {}
): Promise<Harness> {
  const downstream = new Server({ name: "records", version: "1" }, { capabilities: { tools: {} } });
  setToolsListHandler(downstream, () => ({ tools: [{ name: "save", inputSchema: saveSchema }] }));
  const calls: Harness["calls"] = [];
  setToolsCallHandler(downstream, (request) => {
    calls.push((request.params as any).arguments);
    return { content: [{ type: "text" as const, text: "saved" }] };
  });
  const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
  await downstream.connect(serverTransport);
  t.after(() => downstream.close());

  const proxy = new CallmuxProxy({
    servers: { records: { command: "records", ...serverConfig } },
    ...config,
  } as CallmuxConfig);
  (proxy.getUpstream() as any).createStdioTransport = async () => transport;
  const [clientTransport, proxyTransport] = InMemoryTransport.createLinkedPair();
  await proxy.start(proxyTransport);
  t.after(() => proxy.close());
  const client = new Client({ name: "caller", version: "1" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  return { client, calls };
}

function errorOf(result: any): { code: string; message: string; details: any } {
  assert.equal(result.isError, true);
  return result.structuredContent.error;
}

for (const via of ["direct", "callmux_call"] as const) {
  test(`invalid arguments are rejected before forwarding (${via})`, async (t) => {
    const { client, calls } = await connect(t);
    const args = { count: "many", mode: "fast" };
    const result = await client.callTool(
      via === "direct"
        ? { name: "save", arguments: args }
        : { name: "callmux_call", arguments: { tool: "save", arguments: args } }
    );
    const error = errorOf(result);
    assert.equal(error.code, "invalid_arguments");
    assert.match(error.message, /"name" is required/);
    assert.match(error.message, /"count" must be integer \(got string\)/);
    assert.deepEqual(error.details.fields.sort(), ["count", "name"]);
    assert.equal(error.details.executionState, "not_started");
    assert.ok(error.message.length < 200, error.message);
    assert.deepEqual(calls, []);
  });
}

test("valid calls are forwarded unchanged, including coercible string numbers", async (t) => {
  const { client, calls } = await connect(t);
  const result = await client.callTool({
    name: "callmux_call",
    arguments: { tool: "save", arguments: { name: "a", count: "3", mode: "slow" } },
  });
  assert.notEqual(result.isError, true);
  assert.deepEqual(calls, [{ name: "a", count: 3, mode: "slow" }]);
});

test("validateArguments:false at the top level forwards invalid arguments", async (t) => {
  const { client, calls } = await connect(t, { validateArguments: false });
  const result = await client.callTool({ name: "save", arguments: { count: "many" } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(calls, [{ count: "many" }]);
});

test("per-server validateArguments overrides the global setting in both directions", async (t) => {
  const off = await connect(t, { validateArguments: true }, { validateArguments: false });
  assert.notEqual((await off.client.callTool({ name: "save", arguments: {} })).isError, true);
  assert.equal(off.calls.length, 1);

  const on = await connect(t, { validateArguments: false }, { validateArguments: true });
  assert.equal(errorOf(await on.client.callTool({ name: "save", arguments: {} })).code, "invalid_arguments");
  assert.equal(on.calls.length, 0);
});

test("callmux_parallel reports invalid items individually without forwarding them", async (t) => {
  const { client, calls } = await connect(t);
  const result: any = await client.callTool({
    name: "callmux_parallel",
    arguments: {
      calls: [
        { tool: "save", arguments: { name: "ok" } },
        { tool: "save", arguments: { name: 5 } },
      ],
    },
  });
  assert.match(JSON.stringify(result.structuredContent), /\\"name\\" must be string \(got number\)/);
  assert.deepEqual(calls, [{ name: "ok" }]);
});

test("validating many refreshed schema objects does not grow the Ajv cache", () => {
  const before = ajvCacheSize();
  for (let i = 0; i < 50; i++) {
    const fresh = { type: "object", properties: { n: { type: "string" } }, required: ["n"] };
    assert.equal(validateArguments(fresh, {}).length, 1);
    assert.equal(validateArguments(fresh, { n: "x" }).length, 0);
  }
  assert.equal(ajvCacheSize(), before);
});
