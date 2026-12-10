import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  createMcpHandler,
  isJsonContentType,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import type {
  AuthInfo,
  CallToolRequest,
  CallToolResult,
  ListToolsRequest,
  ListToolsResult,
  ProtocolEra,
  ServerContext,
  Transport,
} from "./types.js";

export {
  InMemoryTransport,
  NodeStreamableHTTPServerTransport,
  ProtocolError,
  ProtocolErrorCode,
  SSEServerTransport,
  Server,
  StdioServerTransport,
  createMcpHandler,
  isJsonContentType,
  isLegacyRequest,
  serveStdio,
  toNodeHandler,
  toWebRequest,
};

export interface NormalizedServerContext {
  signal: AbortSignal;
  sessionId?: string;
  meta?: Record<string, unknown>;
  protocolVersion?: string;
  era: ProtocolEra;
  authInfo?: AuthInfo;
}

export function normalizeServerContext(
  server: Server,
  ctx: ServerContext,
  explicitEra?: ProtocolEra
): NormalizedServerContext {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const envelopeVersion = envelope?.["io.modelcontextprotocol/protocolVersion"];
  const protocolVersion =
    typeof envelopeVersion === "string"
      ? envelopeVersion
      : server.getNegotiatedProtocolVersion();
  const era: ProtocolEra =
    explicitEra ??
    (typeof envelopeVersion === "string" || protocolVersion?.startsWith("2026-")
      ? "modern"
      : "legacy");

  return {
    signal: ctx.mcpReq.signal,
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.mcpReq._meta !== undefined
      ? { meta: ctx.mcpReq._meta as Record<string, unknown> }
      : {}),
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    era,
    ...(ctx.http?.authInfo !== undefined ? { authInfo: ctx.http.authInfo } : {}),
  };
}

export function setToolsListHandler(
  server: Server,
  handler: (
    request: ListToolsRequest,
    ctx: ServerContext
  ) => ListToolsResult | Promise<ListToolsResult>
): void {
  server.setRequestHandler("tools/list", handler);
}

export function setToolsCallHandler(
  server: Server,
  handler: (
    request: CallToolRequest,
    ctx: ServerContext
  ) => CallToolResult | Promise<CallToolResult>
): void {
  server.setRequestHandler("tools/call", handler);
}

export function isInitializeRequest(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.jsonrpc === "2.0" &&
    candidate.method === "initialize" &&
    (typeof candidate.id === "string" || typeof candidate.id === "number")
  );
}

export function asLegacySseTransport(transport: SSEServerTransport): Transport {
  return transport as unknown as Transport;
}
