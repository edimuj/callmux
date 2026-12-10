import {
  Client,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  SSEClientTransport,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ToolListChangedNotificationSchema as LegacyToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
  CacheableRequestOptions,
  CallToolRequestOptions,
  CallToolRequestParams,
  CallToolResult,
  ConnectOptions,
  DiscoverResult,
  ListToolsRequest,
  ListToolsResult,
  ProtocolEra,
  Transport,
} from "./types.js";

export {
  Client,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  SSEClientTransport,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StdioClientTransport,
  StreamableHTTPClientTransport,
  UnsupportedProtocolVersionError,
};

export const MODERN_PROTOCOL_ERROR_CODES = new Set<number>([
  -32020,
  -32021,
  -32022,
]);

export function callClientTool(
  client: Client,
  params: CallToolRequestParams,
  options?: CallToolRequestOptions
): Promise<CallToolResult> {
  return client.callTool(params, options);
}

export function onToolsListChanged(
  client: Client,
  handler: () => void | Promise<void>
): void {
  if (client instanceof Client) {
    client.setNotificationHandler("notifications/tools/list_changed", async () => {
      await handler();
    });
    return;
  }
  (
    client as unknown as {
      setNotificationHandler(
        schema: typeof LegacyToolListChangedNotificationSchema,
        cb: () => Promise<void>
      ): void;
    }
  ).setNotificationHandler(LegacyToolListChangedNotificationSchema, async () => {
    await handler();
  });
}

export interface ToolListClient {
  listTools(
    params?: ListToolsRequest["params"],
    options?: { signal?: AbortSignal }
  ): Promise<{ tools: unknown[]; nextCursor?: string }>;
}

export async function listToolsPage(
  client: Pick<Client, "listTools"> | ToolListClient,
  params?: ListToolsRequest["params"],
  options?: CacheableRequestOptions
): Promise<ListToolsResult> {
  if (client instanceof Client) {
    if (!client.getServerCapabilities()?.tools) {
      return { tools: [] };
    }
    return client.request(
      {
        method: "tools/list",
        ...(params !== undefined ? { params } : {}),
      },
      options
    );
  }
  return (await client.listTools(params, options)) as ListToolsResult;
}

export async function connectWithNegotiation(
  client: Client,
  transport: Transport,
  options?: ConnectOptions
): Promise<{
  protocolVersion?: string;
  protocolEra?: ProtocolEra;
  discoverResult?: DiscoverResult;
}> {
  await client.connect(transport, options);
  return {
    protocolVersion: client.getNegotiatedProtocolVersion(),
    protocolEra: client.getProtocolEra(),
    discoverResult: client.getDiscoverResult(),
  };
}

export function isModernProtocolError(error: unknown): boolean {
  if (UnsupportedProtocolVersionError.isInstance(error)) return true;
  if (ProtocolError.isInstance(error) && MODERN_PROTOCOL_ERROR_CODES.has(error.code)) {
    return true;
  }
  return false;
}

export function isNonFallbackHttpConnectError(error: unknown): boolean {
  if (isModernProtocolError(error)) return true;
  if (SdkHttpError.isInstance(error) && (error.status === 401 || error.status === 403)) {
    return true;
  }
  if (
    SdkError.isInstance(error) &&
    (error.code === SdkErrorCode.ClientHttpAuthentication ||
      error.code === SdkErrorCode.ClientHttpForbidden)
  ) {
    return true;
  }
  return false;
}
