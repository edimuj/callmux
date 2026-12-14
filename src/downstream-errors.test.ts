import assert from "node:assert/strict";
import test from "node:test";
import { CallmuxBridge } from "./bridge.js";
import { Client, InMemoryTransport, ProtocolError } from "./mcp-sdk/client.js";
import { Server, setToolsCallHandler, setToolsListHandler } from "./mcp-sdk/server.js";
import { CallmuxProxy } from "./proxy.js";

const failure = {
  code: -32042,
  message: "connection closed | invalid record\n  keep whitespace ",
  data: { record: 7, fields: ["name", null] },
};

for (const kind of ["JSON-RPC", "isError"] as const) {
  test(`callmux_call preserves downstream ${kind} errors through the proxy and bridge`, async (t) => {
    const downstream = new Server(
      { name: "records", version: "1" },
      { capabilities: { tools: {} } }
    );
    setToolsListHandler(downstream, () => ({
      tools: [{ name: "save", inputSchema: { type: "object" } }],
    }));
    const failedResult = {
      isError: true,
      content: [{ type: "text" as const, text: failure.message }],
      structuredContent: { error: failure },
      _meta: { trace: "original" },
    };
    let calls = 0;
    setToolsCallHandler(downstream, () => {
      calls++;
      if (kind === "JSON-RPC") {
        throw new ProtocolError(failure.code, failure.message, failure.data);
      }
      return failedResult;
    });
    const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
    await downstream.connect(serverTransport);
    t.after(() => downstream.close());

    const proxy = new CallmuxProxy({ servers: { records: { command: "records" } } });
    (proxy.getUpstream() as any).createStdioTransport = async () => transport;
    const [proxyClientTransport, proxyTransport] = InMemoryTransport.createLinkedPair();
    await proxy.start(proxyTransport);
    t.after(() => proxy.close());
    const proxyClient = new Client({ name: "bridge-client", version: "1" });
    await proxyClient.connect(proxyClientTransport);

    const bridge = new CallmuxBridge({ url: "http://unused.invalid/mcp", cwd: process.cwd() });
    (bridge as any).connectUpstream = async () => { (bridge as any).client = proxyClient; };
    const [clientTransport, bridgeTransport] = InMemoryTransport.createLinkedPair();
    await bridge.start(bridgeTransport);
    t.after(() => bridge.close());
    const client = new Client({ name: "caller", version: "1" });
    await client.connect(clientTransport);
    t.after(() => client.close());

    const call = client.callTool({
      name: "callmux_call",
      arguments: { tool: "save", outputFormat: "toon" },
    });
    if (kind === "JSON-RPC") {
      await assert.rejects(call, failure);
    } else {
      assert.deepEqual(await call, failedResult);
    }
    assert.equal(calls, 1);
  });
}
