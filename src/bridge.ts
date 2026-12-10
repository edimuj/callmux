import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, ListToolsResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { errorResult } from "./results.js";
import { fetchWithoutUndiciTimeout } from "./http-fetch.js";
import { sameToolList } from "./tool-list.js";
import { listAllTools } from "./tool-discovery.js";
import {
  inferToolPrefixFromToolList,
  normalizeToolPrefix,
  parseMetaToolOperation,
} from "./meta-tools.js";

const BRIDGE_CWD_HEADER = "x-callmux-cwd";
const BRIDGE_CLIENT_HEADER = "x-callmux-client";
const META_TOOL_TIMEOUT_OVERHEAD_MS = 5_000;

function sameToolPage(left: ListToolsResult, right: ListToolsResult): boolean {
  return left.nextCursor === right.nextCursor && sameToolList(left.tools, right.tools);
}

interface BridgeOptions {
  url: string;
  cwd: string;
  headers?: Record<string, string>;
  callTimeoutMs?: number;
  toolPrefix?: string;
}

type ExecutionState = "not_started" | "unknown";

class BridgeOperationFailure extends Error {
  constructor(
    error: unknown,
    readonly executionState: ExecutionState,
    readonly retryAttempted: boolean
  ) {
    super(error instanceof Error ? error.message : String(error));
    this.name = "BridgeOperationFailure";
  }
}

function bridgeExecutionState(error: unknown): ExecutionState {
  return isPreExecutionBridgeError(error) ? "not_started" : "unknown";
}

function combineExecutionStates(
  ...states: ExecutionState[]
): ExecutionState {
  return states.every((state) => state === "not_started")
    ? "not_started"
    : "unknown";
}

function bridgeHeaders(options: BridgeOptions): Record<string, string> {
  return {
    ...(options.headers ?? {}),
    [BRIDGE_CWD_HEADER]: options.cwd,
    [BRIDGE_CLIENT_HEADER]: "stdio-bridge",
  };
}

export class CallmuxBridge {
  private server: Server;
  private client: Client | undefined;
  private transport: StreamableHTTPClientTransport | undefined;
  private reconnectPromise: Promise<void> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempts = 0;
  private cachedTools: Tool[] = [];
  private cachedToolPages = new Map<string | undefined, ListToolsResult>();
  private hasReturnedTools = false;
  private inferredToolPrefix: string | undefined;
  private lastConnectError: string | undefined;
  private closed = false;

  constructor(private options: BridgeOptions) {
    if (options.toolPrefix !== undefined) {
      normalizeToolPrefix(options.toolPrefix);
    }
    this.server = new Server(
      { name: "callmux-bridge", version: "0.1.0" },
      { capabilities: { tools: { listChanged: true } } }
    );

    this.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      const cursor = request.params?.cursor;
      try {
        const result = await this.withReconnect(
          (client) => client.listTools(request.params),
          { idempotent: true }
        );
        const previous = this.cachedToolPages.get(cursor);
        const changed = previous !== undefined && !sameToolPage(previous, result);
        if (changed) {
          this.cachedToolPages.clear();
          this.cachedTools = [];
        }
        this.cachedToolPages.set(cursor, result);
        if (previous === undefined || changed) {
          for (const tool of result.tools) this.cachedTools.push(tool);
          this.inferredToolPrefix = inferToolPrefixFromToolList(this.cachedTools);
        }
        this.hasReturnedTools = true;
        if (changed) {
          await this.server.sendToolListChanged().catch(() => undefined);
        }
        return result;
      } catch (error) {
        this.scheduleReconnect();
        this.hasReturnedTools = true;
        const cached = this.cachedToolPages.get(cursor);
        if (cached) return cached;
        if (cursor === undefined) return { tools: [] };
        throw error;
      }
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      try {
        return await this.withReconnect((client) => client.callTool(
          request.params,
          undefined,
          {
            ...deriveBridgeCallOptions(
              request.params.name,
              request.params.arguments,
              this.options.callTimeoutMs,
              this.options.toolPrefix ?? this.inferredToolPrefix
            ),
            signal: extra.signal,
          }
        ), { idempotent: this.toolAllowsReplay(request.params.name) }) as unknown as CallToolResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const reconnectable = isReconnectableBridgeError(error);
        const executionState = error instanceof BridgeOperationFailure
          ? error.executionState
          : bridgeExecutionState(error);
        const code = reconnectable
          ? "bridge_upstream_unavailable"
          : "bridge_tool_call_failed";
        if (code === "bridge_upstream_unavailable") {
          // Warm the connection in the background with backoff so the next
          // call is more likely to land on a live upstream.
          this.scheduleReconnect();
        }
        return errorResult(code, message, {
          tool: request.params.name,
          url: this.options.url,
          retryable: reconnectable,
          safeToRetry:
            executionState === "not_started" ||
            this.toolAllowsReplay(request.params.name),
          executionState,
          ...(error instanceof BridgeOperationFailure && error.retryAttempted
            ? { retryAttempted: true }
            : {}),
          ...(this.lastConnectError ? { lastConnectError: this.lastConnectError } : {}),
        });
      }
    });
  }

  async start(clientTransport: Transport): Promise<void> {
    try {
      await this.connectUpstream();
    } catch (error) {
      this.lastConnectError = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect();
    }
    await this.server.connect(clientTransport);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await this.server.close();
    await this.reconnectPromise?.catch(() => undefined);
    await this.closeUpstream();
  }

  private async withReconnect<T>(
    operation: (client: Client) => Promise<T>,
    options: { idempotent?: boolean } = {}
  ): Promise<T> {
    const client = await this.ensureUpstream();
    try {
      return await operation(client);
    } catch (error) {
      if (!isReconnectableBridgeError(error)) {
        throw error;
      }

      const initialExecutionState = bridgeExecutionState(error);

      // Reconnect regardless — the connection is known-bad — so the next call
      // (or a caller-driven retry) lands on a live upstream.
      try {
        await this.reconnectUpstream();
      } catch (reconnectError) {
        throw new BridgeOperationFailure(
          reconnectError,
          initialExecutionState,
          false
        );
      }

      // Only replay the operation automatically when it's safe to do so:
      //  - idempotent reads (tools/list), or
      //  - a *pre-execution* failure where the request provably never ran
      //    downstream (connection refused, unknown/expired session, client not
      //    connected — the send failed before the listener executed anything).
      // A mid-flight transport drop (socket hang up, ECONNRESET, connection
      // closed, fetch failed) may have executed the call already, so silently
      // re-invoking it would double any side effects. Re-throw those instead
      // and let the handler surface a retryable error the model can act on.
      if (options.idempotent || isPreExecutionBridgeError(error)) {
        try {
          return await operation(await this.ensureUpstream());
        } catch (retryError) {
          throw new BridgeOperationFailure(
            retryError,
            combineExecutionStates(
              initialExecutionState,
              bridgeExecutionState(retryError)
            ),
            true
          );
        }
      }
      throw error;
    }
  }

  private async ensureUpstream(): Promise<Client> {
    if (this.client) return this.client;
    await this.reconnectUpstream();
    if (!this.client) {
      throw new Error("bridge is not connected to upstream MCP server");
    }
    return this.client;
  }

  private toolAllowsReplay(name: string): boolean {
    const annotations = this.cachedTools.find((tool) => tool.name === name)?.annotations;
    return (
      annotations?.readOnlyHint === true ||
      annotations?.idempotentHint === true
    );
  }

  private async reconnectUpstream(): Promise<void> {
    if (!this.reconnectPromise) {
      this.reconnectPromise = (async () => {
        await this.closeUpstream();
        await this.connectUpstream();
        this.reconnectAttempts = 0;
        await this.refreshToolList();
      })().finally(() => {
        this.reconnectPromise = undefined;
      });
    }

    await this.reconnectPromise;
  }

  private async refreshToolList(): Promise<void> {
    if (!this.client || !this.hasReturnedTools) return;
    try {
      const result = await listAllTools(this.client);
      const changed = !sameToolList(result.tools, this.cachedTools);
      this.cachedTools = result.tools;
      this.cachedToolPages = result.pages;
      this.inferredToolPrefix = inferToolPrefixFromToolList(this.cachedTools);
      if (changed) {
        await this.server.sendToolListChanged().catch(() => undefined);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[callmux] Warning: bridge tools refresh failed: ${message}\n`);
    }
  }

  private installUpstreamNotificationHandlers(client: Client): void {
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      await this.refreshToolList();
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.client || this.reconnectPromise || this.reconnectTimer) return;
    const delayMs = Math.min(10_000, 250 * (2 ** Math.max(0, this.reconnectAttempts)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.reconnectAttempts++;
      this.reconnectUpstream().catch((error) => {
        this.lastConnectError = error instanceof Error ? error.message : String(error);
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async connectUpstream(): Promise<void> {
    if (this.closed) {
      throw new Error("bridge is closed");
    }

    const url = new URL(this.options.url);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: bridgeHeaders(this.options),
      },
      fetch: fetchWithoutUndiciTimeout,
    });
    const client = new Client(
      { name: "callmux-bridge", version: "0.1.0" },
      { capabilities: {} }
    );

    try {
      await client.connect(transport);
      this.installUpstreamNotificationHandlers(client);
    } catch (error) {
      await client.close().catch(() => undefined);
      await transport.close?.().catch(() => undefined);
      throw error;
    }

    this.client = client;
    this.transport = transport;
    this.lastConnectError = undefined;
  }

  private async closeUpstream(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = undefined;
    this.transport = undefined;

    await transport?.terminateSession().catch(() => undefined);
    await client?.close().catch(() => undefined);
    await transport?.close?.().catch(() => undefined);
  }

}

export function deriveBridgeCallOptions(
  toolName: string,
  args: unknown,
  configuredTimeoutMs?: number,
  toolPrefix?: string
): { timeout: number } | undefined {
  const configured = positiveTimeoutMs(configuredTimeoutMs);
  const metaTimeout = derivedMetaToolRequestTimeoutMs(toolName, args, configured, toolPrefix);
  const timeout = maxDefined(configured, metaTimeout);
  return timeout === undefined ? undefined : { timeout };
}

function derivedMetaToolRequestTimeoutMs(
  toolName: string,
  args: unknown,
  defaultChildTimeoutMs: number | undefined,
  toolPrefix?: string
): number | undefined {
  if (!isRecord(args)) return undefined;

  const metaOp = parseMetaToolOperation(toolName, toolPrefix);
  if (metaOp === "call") {
    return addTimeoutOverhead(
      positiveTimeoutMs(args.timeoutMs) ??
        defaultChildTimeoutMs
    );
  }

  if (metaOp === "parallel" && Array.isArray(args.calls)) {
    const childTimeouts = args.calls
      .filter(isRecord)
      .map((call) =>
        positiveTimeoutMs(call.timeoutMs) ??
        defaultChildTimeoutMs
      );
    return addTimeoutOverhead(sumDefined(...childTimeouts));
  }

  if (metaOp === "batch" && Array.isArray(args.items)) {
    const batchTimeout = positiveTimeoutMs(args.timeoutMs) ?? defaultChildTimeoutMs;
    const totalChildTimeout = args.items
      .filter(isRecord)
      .map((item) =>
        positiveTimeoutMs(item.timeoutMs) ??
        batchTimeout
      )
      .reduce<number | undefined>((total, timeout) => {
        if (timeout === undefined) return total;
        return (total ?? 0) + timeout;
      }, undefined);
    return addTimeoutOverhead(totalChildTimeout);
  }

  if (metaOp === "pipeline" && Array.isArray(args.steps)) {
    const totalChildTimeout = args.steps
      .filter(isRecord)
      .map((step) =>
        positiveTimeoutMs(step.timeoutMs) ??
        defaultChildTimeoutMs
      )
      .reduce<number | undefined>((total, timeout) => {
        if (timeout === undefined) return total;
        return (total ?? 0) + timeout;
      }, undefined);
    return addTimeoutOverhead(totalChildTimeout);
  }

  return undefined;
}

function positiveTimeoutMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function maxDefined(...values: Array<number | undefined>): number | undefined {
  let max: number | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    max = max === undefined ? value : Math.max(max, value);
  }
  return max;
}

function sumDefined(...values: Array<number | undefined>): number | undefined {
  let total: number | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    total = Math.min(Number.MAX_SAFE_INTEGER, (total ?? 0) + value);
  }
  return total;
}

function addTimeoutOverhead(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, timeoutMs + META_TOOL_TIMEOUT_OVERHEAD_MS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isReconnectableBridgeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return [
    /unknown session/i,
    /re-initialize/i,
    /connection closed/i,
    /socket hang up/i,
    /econnrefused/i,
    /econnreset/i,
    /fetch failed/i,
    /transport.*closed/i,
    /not connected/i,
    // The MCP SDK's per-request `timeout` (callTimeoutMs) rejects the local
    // call but does NOT abort the in-flight HTTP request — the transport has
    // a single AbortController shared by every send(), not one per request,
    // so only transport.close() can actually cancel the pending fetch. Treat
    // a client-side timeout as reconnectable so withReconnect closes and
    // reopens the transport, aborting the orphaned request instead of
    // leaking it. Previously undici's fixed 300s ceiling bounded that leak;
    // now that fetchWithoutUndiciTimeout disables it, an unmatched timeout
    // here would hang the socket indefinitely (#50 follow-up).
    /request timed out/i,
    /maximum total timeout exceeded/i,
  ].some((pattern) => pattern.test(message));
}

/**
 * A subset of reconnectable errors that provably occur BEFORE the request
 * reached and executed downstream, so replaying the operation cannot duplicate
 * a side effect:
 *  - `econnrefused` — TCP connect refused; nothing was ever sent.
 *  - `not connected` — the client had no transport; the SDK threw before send.
 *  - `unknown session` / `re-initialize` — the listener rejected the stale
 *    session at the HTTP layer (e.g. after a daemon restart) before dispatching
 *    the tool call.
 * Everything else in isReconnectableBridgeError (socket hang up, ECONNRESET,
 * connection closed, fetch failed) is a mid-flight drop of ambiguous timing and
 * is NOT treated as pre-execution.
 */
function isPreExecutionBridgeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return [
    /unknown session/i,
    /re-initialize/i,
    /econnrefused/i,
    /not connected/i,
  ].some((pattern) => pattern.test(message));
}
