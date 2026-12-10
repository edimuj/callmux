# Design Note: MCP `2026-07-28` Support via SDK v2 (Thin Slice)

*Issue: [#58](https://github.com/edimuj/callmux/issues/58)*
*Status: Implemented — thin slice*

## 1. Goal and Package Strategy

MCP revision `2026-07-28` replaces the stateful `initialize` / `Mcp-Session-Id` model with stateless per-request `_meta` envelopes (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities`, `io.modelcontextprotocol/clientInfo`), adds `server/discover`, requires `ttlMs` and `cacheScope` cache hints on cacheable responses, and replaces `GET /mcp` / `resources/subscribe` with `subscriptions/listen`.

`@modelcontextprotocol/sdk` stays on the `1.32.x` line (protocol `2025-11-25` only). Protocol `2026-07-28` ships in the split SDK v2 packages:

| Package | Version | Role in callmux |
|:--------|:--------|:----------------|
| `@modelcontextprotocol/server` | `2.5.0` | `Server`, `createMcpHandler`, `isLegacyRequest`, `PerRequestHTTPServerTransport`, `serveStdio` (`./stdio`), `InMemoryTransport`, protocol types |
| `@modelcontextprotocol/client` | `2.5.0` | `Client` (with `versionNegotiation`), `StreamableHTTPClientTransport`, `SSEClientTransport`, `StdioClientTransport` (`./stdio`) |
| `@modelcontextprotocol/node` | `2.1.2` | `NodeStreamableHTTPServerTransport`, `toNodeHandler`, `toWebRequest` for `node:http` integration in `CallmuxListener` |
| `@modelcontextprotocol/sdk` | `1.32.x` | Quarantined behind the compatibility layer for legacy `SSEServerTransport` (`/sse` + `/messages`), which SDK v2 removed, and kept in tests for real v1 wire-interop coverage |

Compatibility note: `@modelcontextprotocol/server@2.5.0` and `@modelcontextprotocol/client@2.5.0` depend on `@modelcontextprotocol/core@2.5.0` and `zod@^4.2.0` on Node `>=20`. Callmux already targets Node `>=22.19.0` and `zod@^4.3.6`, so v1 (`1.32.x`) and v2 (`2.5.0`) coexist cleanly on Zod v4.

Dependencies in `package.json`: add `@modelcontextprotocol/server@^2.5.0`, `@modelcontextprotocol/client@^2.5.0`, and `@modelcontextprotocol/node@^2.1.2`; keep `@modelcontextprotocol/sdk` at `^1.29.0` (resolved to `1.32.2` in `package-lock.json`) while quarantined behind `src/mcp-sdk/` and used for v1 wire-interop tests. Update `package-lock.json` via `npm install`.

---

## 2. Compatibility Layer (`src/mcp-sdk/`)

Today, 18 production files under `src/` import directly from `@modelcontextprotocol/sdk/*`:
- **Type-only imports (13 files):** `types.ts`, `results.ts`, `cache.ts`, `handlers.ts`, `meta-tools.ts`, `tool-list.ts`, `schema-compression.ts`, `response-store.ts`, `fan-out-brief.ts`, `dashboard.ts`, `listener-client.ts`, `http-fetch.ts`, `tool-discovery.ts`.
- **Runtime imports (5 files):** `upstream.ts`, `listener.ts`, `proxy.ts`, `bridge.ts`, `bin/callmux.ts`.

### Placement and Structure

Introduce a single internal boundary at `src/mcp-sdk/` and make it the **only** directory in `src/` that imports `@modelcontextprotocol/*`:

- `src/mcp-sdk/types.ts` — Re-exports shared types (`Tool`, `CallToolResult`, `ListToolsResult`, `Transport`, `FetchLike`, `PriorDiscovery`, `CacheHint`, `ProtocolEra`) from SDK v2.
- `src/mcp-sdk/client.ts` — Wraps v2 `Client`, `StdioClientTransport`, `StreamableHTTPClientTransport`, `SSEClientTransport`, plus small helpers that smooth the v1→v2 call sites (`callTool`, `onToolsListChanged`, `connectWithNegotiation`).
- `src/mcp-sdk/server.ts` — Wraps v2 `Server`, `createMcpHandler`, `isLegacyRequest`, `serveStdio`, `StdioServerTransport`, `NodeStreamableHTTPServerTransport`, `toNodeHandler`, `toWebRequest`, plus the quarantined v1 `SSEServerTransport` adapter for `/sse` and `/messages`.

### Concrete SDK v1 → v2 Differences Absorbed Here

1. **Request & notification handler registration:** v2 replaces Zod request/notification schemas with method strings:
   - `server.setRequestHandler("tools/list", handler)` and `server.setRequestHandler("tools/call", handler)` instead of `ListToolsRequestSchema` / `CallToolRequestSchema` (`src/proxy.ts`, `src/listener.ts`, `src/bridge.ts`).
   - `client.setNotificationHandler("notifications/tools/list_changed", handler)` instead of `ToolListChangedNotificationSchema` (`src/upstream.ts`, `src/bridge.ts`).
2. **Server handler context (`ServerContext` vs v1 `extra`):** v2 passes `ctx: ServerContext` where `extra.signal` moves to `ctx.mcpReq.signal`, `extra._meta` moves to `ctx.mcpReq._meta` (with reserved `io.modelcontextprotocol/*` keys lifted onto `ctx.mcpReq.envelope`), and `ctx.sessionId` / `ctx.http?.authInfo` remain accessible. A thin helper in `src/mcp-sdk/server.ts` normalizes `{ signal, sessionId, meta, protocolVersion, era }` for `CallmuxProxy` and `CallmuxListener`.
3. **Why low-level `Server` instead of `McpServer`:** SDK v2 marks `Server` `@deprecated` in favor of `McpServer`, but `McpServer.registerTool` assumes static Zod/StandardSchema tool definitions. Callmux dynamically proxies arbitrary downstream JSON Schemas (`Tool[]`), applies schema compression, `toolPrefix`, `metaOnly`, and live hot-reloads. Both `createMcpHandler` and `serveStdio` explicitly accept `McpServerFactory = (ctx: McpRequestContext) => McpServer | Server | Promise<McpServer | Server>`, so staying on low-level `Server` is supported and avoids schema re-wrapping.
4. **Client `callTool` arity:** v2 `client.callTool(params, options)` removes v1's 2nd `resultSchema` argument (`src/upstream.ts` and `src/bridge.ts` previously passed `(params, undefined, options)`).
5. **Client `listTools` pagination & caching:** v2 `client.listTools()` with no `cursor` auto-aggregates pages (default cap `listMaxPages: 64`, vs callmux's `MAX_TOOL_LIST_PAGES = 1_000` in `src/tool-discovery.ts`) and reads/writes SDK v2's `ResponseCacheStore` when `ttlMs > 0`. To preserve exact per-page cursor walking, repeated-cursor detection, `CallmuxBridge`'s `cachedToolPages`, and fresh `list_changed` reloads, `listToolsPage()` in `src/mcp-sdk/client.ts` invokes `client.request({ method: "tools/list", params }, options)` on SDK v2 `Client` instances and falls back to `client.listTools(params, options)` for v1/mock clients. Similarly, `onToolsListChanged()` uses the string method name on v2 `Client` instances and falls back to v1's `ToolListChangedNotificationSchema` for v1/mock clients.
6. **Widened `structuredContent` type (SEP-2106):** `CallToolResult.structuredContent` widens from `Record<string, unknown> | undefined` (v1) to `unknown` (v2). Existing `isRecord(...)` checks remain valid; unchecked casts (e.g. `src/listener.ts:622`, `src/handlers.ts:999`) need narrowing. On the server side, `tools/call` handlers should run `server.projectCallToolResult(result, advertisedOutputSchema)` so a non-object `structuredContent` from a `2026-07-28` downstream is wrapped safely for `2025-11-25` clients.
7. **Legacy `SSEServerTransport` quarantine:** `@modelcontextprotocol/server@2.5.0` and `@modelcontextprotocol/node@2.1.2` dropped `SSEServerTransport`. In the thin slice, `src/mcp-sdk/server.ts` re-exports `SSEServerTransport` from `@modelcontextprotocol/sdk/server/sse.js` and adapts it to the structural v2 `Transport` interface so `/sse` and `/messages` in `src/listener.ts` continue working unchanged. A later cleanup can either replace it with a small local SSE transport or retire `/sse`.

---

## 3. Per-Connection Protocol Negotiation

### A. Inbound Clients → Callmux

#### Shared HTTP Listener (`src/listener.ts`, `/mcp`)

Callmux keeps its existing `node:http` front door (source IP allowlist, bearer/OIDC auth, abuse limits, per-tool `requestBodyMaxBytes` overrides, request IDs, audit logging) and splits `/mcp` dispatch using SDK v2's mixed-era composition pattern:

1. **Modern handler (`2026-07-28`):** `CallmuxListener` creates one `McpHttpHandler` via `createMcpHandler(factory, { legacy: "reject", maxRequestBodySize })` where `factory(ctx)` returns a lightweight `Server` sharing the listener's current `UpstreamManager`, `CallCache`, `ResponseStore`, and `AsyncLocalStorage` contexts. Each modern request runs over `PerRequestHTTPServerTransport` — completely stateless, no `Mcp-Session-Id`, and no entry in `this.sessions`.
2. **Request classification on `POST /mcp`:** After `CallmuxListener` reads and parses the body once (`readBody` + `parseJsonBody`, preserving per-tool body-size limits and `context.payload`), build a Web `Request` via `toWebRequest(req, parsed, { signal: context.abortController.signal })` and call SDK v2's `await isLegacyRequest(webReq, parsed)`.
   - `false` (carries the `2026-07-28` `_meta` envelope claim, including `server/discover`, modern `tools/list` / `tools/call`, and modern validation-ladder errors `-32020`, `-32022`, `-32602`): dispatch to `modernHandler` via `toNodeHandler` (passing `parsed` so the body is not re-read). Authentication and RBAC continue to flow through `CallmuxListener`'s existing `authzContext` `AsyncLocalStorage` (carrying callmux's `AuthorizationPrincipal`) and `requestContext` ALS (carrying `httpReq` for per-request headers) wrapped around `modernNodeHandler`, rather than passing a separate `authInfo` object.
   - `true` (claim-less `initialize`, `Mcp-Session-Id` requests, or non-POST `GET`/`DELETE` session operations): dispatch to the existing stateful session path, swapping v1 `StreamableHTTPServerTransport` for `NodeStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), ... })`.
3. **Per-request context for stateless `2026-07-28` calls:** `resolveToolCallContext` reads `cwd`, `forwardedHeaders`, and `clientKind` from `SessionEntry` and falls back to `server.listRoots()` on legacy sessions. On `2026-07-28` there is no `SessionEntry` and `server.listRoots()` throws (`_assertPushApiInServedEra`). For modern requests, derive `cwd` (`x-callmux-cwd` header or `ctx.mcpReq._meta.callmux.cwd`), `forwardedHeaders` (configured `forwardHeaders` from current `req.headers`), and `clientKind` (`x-callmux-client`) directly from the current HTTP request via `requestContext` ALS, and skip `listRoots()`.
4. **Legacy `/sse` and `/messages`:** Unchanged; always served by the quarantined `SSEServerTransport` on legacy `Server` instances.

#### Stdio Mode (`src/proxy.ts`, `src/bin/callmux.ts`)

Replace direct `this.server.connect(transport)` in `CallmuxProxy.start(transport)` with `serveStdio(factory, { legacy: "serve", transport })` from `@modelcontextprotocol/server/stdio`:
- `serveStdio` inspects the opening message on the transport.
- A `server/discover` probe or `2026-07-28` enveloped request constructs a modern-era `Server` (`ctx.era === "modern"`). If the client probes `server/discover` and then falls back to `initialize`, `serveStdio` cleanly discards the probe instance and pins a legacy instance.
- A claim-less `initialize` pins a legacy-era `Server` (`ctx.era === "legacy"`) for the lifetime of the pipe.
- Accepting an explicit `transport` preserves `CallmuxProxy.start(transport: Transport)` for both `StdioServerTransport` in `src/bin/callmux.ts` and `InMemoryTransport` in tests.

### B. Callmux → Downstream Servers (`src/upstream.ts`)

SDK v2's `Client` defaults to `versionNegotiation: { mode: "legacy" }`. `UpstreamManager` opts into per-downstream negotiation by transport type:

- **Streamable HTTP (`StreamableHTTPClientTransport`):** Construct `Client` with `versionNegotiation: { mode: "auto", probe: { timeoutMs: probeTimeoutMs } }` where `probeTimeoutMs` is managed separately from `connectTimeoutMs` (`DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS = 10_000`, overrideable via `protocolProbeTimeoutMs`, and bounded cleanly below `connectTimeoutMs` when `connectTimeoutMs` is small). `client.connect(transport)` sends `server/discover` in-place; a valid `2026-07-28` response negotiates `'modern'` (attaching the `_meta` envelope and `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers per request, with no `initialize` or `Mcp-Session-Id`). Legacy signals fall back cleanly to the `2025-11-25` `initialize` handshake. An HTTP probe timeout rejects as an outage rather than misclassifying the server as legacy.
- **Stdio (`StdioClientTransport`):** Construct `Client` with `versionNegotiation: { mode: "auto", probe: { timeoutMs: probeTimeoutMs } }`. SDK v2 runs the `server/discover` probe against a short-lived disposable sibling process (stderr discarded), reaps it, and starts the real child once the era is known; a silent or exiting child on the probe is treated as legacy and falls back to `initialize`. On connect timeout during the sibling probe, `closeQuietly` always closes the transport (even before the session child spawns) and awaits bounded probe cleanup so no sibling or session child process leaks.
  - **Caching `PriorDiscovery`:** Store the negotiated verdict (`{ kind: "modern", discover }` from `client.getDiscoverResult()`, or `{ kind: "legacy" }`) per server config in `UpstreamManager` (with a bounded 5-minute TTL and invalidation on config reload/close; if a cached prior fails on connect, invalidate it and retry once with a fresh probe). Pass `client.connect(transport, { prior })` when spawning **session-scoped stdio clients** (`cwdMode: "session"`) and on reconnects so callmux does not double-spawn a probe child on every session CWD or reconnect.
- **Legacy SSE (`SSEClientTransport`):** Always pass `versionNegotiation: { mode: "legacy" }` (both when `config.transport === "sse"` and in the SSE fallback arm of `connectWithFallback`).
- **Auto-transport fallback (`connectWithFallback` in `src/upstream.ts`):** Try Streamable HTTP with `mode: "auto"` first; only fall back to `SSEClientTransport` on transport/HTTP errors indicative of an SSE-only server (e.g. 404/405/network rejection), not on a modern protocol error like `UnsupportedProtocolVersionError` (`-32020`/`-32021`/`-32022`) or auth `401`/`403`.
- **Diagnostics:** Record `protocolVersion` (`client.getNegotiatedProtocolVersion()`) and `protocolEra` (`client.getProtocolEra()`) on `ConnectedServer` and `ServerInfo`, and log the negotiated protocol era and version per downstream on connect and reconnect.

---

## 4. Capability Matrix and Thin-Slice Boundary

### Thin-Slice Boundary

**Exact thin slice:** One `2026-07-28` client and one `2025-11-25` client working concurrently through the same callmux instance (`CallmuxListener` on `/mcp`, and independently `CallmuxProxy` over stdio/in-memory), backed by one downstream server (on either `2026-07-28` or `2025-11-25`), **tools only** (`tools/list`, `tools/call`, and callmux meta-tools).

### Capability Disposition

| Capability | Thin Slice | Design Decision |
|:-----------|:-----------|:----------------|
| **`server/discover`** | **IN** | Served automatically by SDK v2 `Server` (`_ondiscover`) via `createMcpHandler` and `serveStdio`, advertising `supportedVersions: ["2026-07-28"]`, tool capabilities, and `{ name: "callmux", version: VERSION }`. Consumed downstream via `Client` `versionNegotiation: { mode: "auto" }`. |
| **Stateless Streamable HTTP (`2026-07-28`)** | **IN** | Served on `/mcp` via `isLegacyRequest` → `createMcpHandler(factory, { legacy: "reject" })` + `PerRequestHTTPServerTransport`. No `initialize`, no `Mcp-Session-Id`. Coexists on `/mcp` with stateful `2025-11-25` sessions (`NodeStreamableHTTPServerTransport`). |
| **Required cache hints (`ttlMs`, `cacheScope`)** | **IN (compliant defaults)** | MCP `2026-07-28` requires `ttlMs` and `cacheScope` on `server/discover` and `tools/list` (`CacheableResult`). SDK v2 `Server` automatically emits compliant conservative defaults (`ttlMs: 0`, `cacheScope: "private"`) on `2026-07-28` responses and omits them on `2025-era` responses. **OUT of thin slice:** configurable non-zero TTLs, propagating downstream `ttlMs`/`cacheScope`, or sharing SDK v2's `ResponseCacheStore` across downstream `Client`s (callmux's `CallCache` caches `tools/call`, not `tools/list`). |
| **Subscriptions (`subscriptions/listen`)** | **OUT (Slice 2)** | In the thin slice, the server factory advertises `{ tools: {} }` (no `listChanged: true`) for `ctx.era === "modern"` and keeps `{ tools: { listChanged: true } }` for `ctx.era === "legacy"`. SDK v2's built-in listen router automatically narrows `honoredFilter` against advertised capabilities, so modern clients are never promised notifications that are not yet wired. **Slice 2** wires `UpstreamManager.subscribeToolSuiteChanges` → `McpHttpHandler.notify.toolsChanged()` (HTTP) + `StdioListenRouter` (stdio), opens `client.listen({ toolsListChanged: true })` against `2026-07-28` downstreams with re-listen on disconnect, and accounts for open subscription streams under listener capacity/abuse limits. |
| **Bridge, CLI, and Doctor (`bridge.ts`, `listener-client.ts`, `doctor.ts`)** | **OUT (compat-only in thin slice)** | Move imports to `src/mcp-sdk/` so the repo compiles cleanly, keeping `2025-11-25` wire behavior unchanged in the thin slice. Upgrading `bridge.ts` to `mode: "auto"` and switching one-shot `listener-client.ts` / `doctor.ts` calls to stateless `2026-07-28` (eliminating `initialize` + `DELETE` round trips) is a clean follow-up slice. |
| **Resources, Prompts, MRTR (`input_required`), Sampling, Logging, Tasks extension, `x-mcp-header`** | **OUT** | Callmux is tools-only today. Non-tool primitives, multi-round-trip `input_required` passthrough, and `x-mcp-header` parameter mirroring are out of scope for the thin slice. |

---

## 5. Risks and Open Questions

### Risks

1. **Stdio probe double-spawn overhead and misclassification risk (`mode: "auto"`):** SDK v2's `StdioClientTransport` probe spawns a disposable child process before the real child, and treats a timed-out stdio probe as a legacy server. If `probe.timeoutMs` were coupled directly to a short `connectTimeoutMs`, slow-starting modern stdio downstreams (e.g. `npx` cold start) could silently land on `2025-11-25`, while a silent legacy server could exhaust `connectTimeoutMs` before fallback. **Mitigation:** Use a separate protocol probe timeout (`DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS = 10_000`, overrideable via `protocolProbeTimeoutMs`, leaving fallback headroom within `connectTimeoutMs`), log the negotiated protocol era and version per downstream, cache `PriorDiscovery` per server in `UpstreamManager` (invalidated on reload/TTL), and test slow-starting modern stdio classification.
2. **Stateless `2026-07-28` calls lack `SessionEntry` and `listRoots()`:** `CallmuxListener` stores per-session `cwd` and `forwardedHeaders` on `SessionEntry` and invokes `server.listRoots()` on demand in `resolveToolCallContext` (`src/listener.ts`). On `2026-07-28`, `server.listRoots()` throws and there is no session object. **Mitigation:** Resolve `cwd` and `forwardedHeaders` directly from each HTTP request's headers (via `requestContext` ALS) and `ctx.mcpReq._meta`, and gate `listRoots()` on `era === "legacy"`.
3. **Legacy `/sse` removal in SDK v2:** Because `@modelcontextprotocol/server@2.5.0` removed `SSEServerTransport`, dropping `@modelcontextprotocol/sdk` immediately would break `/sse` + `/messages`. **Mitigation:** Keep `@modelcontextprotocol/sdk` (`1.32.x`) quarantined inside `src/mcp-sdk/server.ts` for `SSEServerTransport` during the thin slice, and confirm structural `Transport` compatibility between v1 `SSEServerTransport` and v2 `Server` in tests.
4. **Body-size limits, `AsyncLocalStorage`, auth, and abort propagation through `toWebRequest` / `toNodeHandler`:** `CallmuxListener` pre-reads and parses the body to enforce per-tool `requestBodyMaxBytes` and populate `RequestContext.payload`, and relies on `AsyncLocalStorage` (`authzContext`, `requestContext`) inside handlers rather than passing `authInfo` separately to `handler.fetch`. Passing `parsed` to `toWebRequest(req, parsed, { signal })` and `modernNodeHandler(req, res, parsed)` avoids re-reading the Node stream, while preserving ALS (`authzContext` / `requestContext`) and client disconnect aborts (`res.on("close")`) into `tools/call` handlers.
5. **Downstream `listTools` auto-pagination vs `src/tool-discovery.ts`:** SDK v2's `Client.listTools()` auto-aggregates up to `listMaxPages` (default `64`) when called without `cursor`, whereas callmux's `listAllTools()` (`src/tool-discovery.ts`) walks cursors up to `1_000` pages and records per-page snapshots for `CallmuxBridge`. Passing explicit cursors or raising `listMaxPages` must be verified so paginated downstreams and `src/tool-pagination.test.ts` do not regress.
6. **Downstream error classification (`src/upstream.ts:438`):** `classifyToolCallFailure` treats `"mcp-session-id"` / `"invalid session"` as retryable pre-execution session errors. On `2026-07-28` downstreams there are no sessions; new spec error codes (`-32020` `HeaderMismatch`, `-32021` `MissingRequiredClientCapability`, `-32022` `UnsupportedProtocolVersion`) should classify as non-retryable `"protocol"` errors rather than triggering reconnect loops.
7. **Listener observability and version string consistency:** `CallmuxListener.createSession()` currently hardcodes `version: "0.1.0"` instead of `VERSION` (`src/listener.ts:2094`), and `/health` / `callmux_status` report `activeSessions` from `this.sessions.size` (which only counts legacy stateful sessions). Documenting that stateless `2026-07-28` traffic does not create entries in `this.sessions` avoids operator confusion.

### Open Questions

1. **Per-downstream protocol override in config?** Should `ServerConfig` eventually support an optional `protocolVersion?: "auto" | "2026-07-28" | "2025-11-25"` escape hatch for slow or quirky stdio servers where probing is undesirable? Not needed for the thin slice (default `"auto"`), but worth deciding before Slice 2.
2. **When to drop `@modelcontextprotocol/sdk` (`1.32.x`) from runtime dependencies?** Keeping it quarantined for `SSEServerTransport` minimizes thin-slice blast radius; deciding whether to replace `SSEServerTransport` with a minimal local implementation or deprecate `/sse` determines when the v1 runtime dependency can be removed.
3. **Cache hints policy in Slice 2:** Should `callmux` expose configurable `cacheHints` for `tools/list` / `server/discover` or derive `ttlMs` as `min(downstream ttlMs)` across connected servers (clamped to `"private"` whenever authorization/RBAC or per-principal tool filtering is enabled)?
4. **Low-level `Server` and `x-mcp-header` (SEP-2243):** SDK v2's `createMcpHandler` only runs automatic `Mcp-Param-*` header validation when the factory returns `McpServer`, not low-level `Server`. If callmux ever proxies tools declaring `x-mcp-header`, we will need explicit validation or forwarding in the thin `Server` wrapper.

---

## 6. Test Plan

All tests run under `npm test` (`node --test`), using ephemeral localhost ports (`port: 0`) or `InMemoryTransport`, deterministic fixtures, no wall-clock sleeps, and no live network access. Tests that pass a custom `UpstreamManager` to `CallmuxListener` must close both `listener` and `upstream` in `finally`.

### New Suite (`src/protocol-2026-07-28.test.ts`)

1. **Core Done-when matrix — dual clients through one `CallmuxListener` (`/mcp`):**
   - Spin up one `CallmuxListener` with a single downstream tool server.
   - Connect **Client A** using SDK v2 `Client` with `versionNegotiation: { mode: { pin: "2026-07-28" } }` over `StreamableHTTPClientTransport`.
   - Connect **Client B** using a real `@modelcontextprotocol/sdk` (`1.32.x`) v1 `Client` (or v2 `Client` with `mode: "legacy"`) speaking `2025-11-25` over `StreamableHTTPClientTransport`.
   - Run the full matrix with the downstream server on **(a) `2026-07-28`** and **(b) `2025-11-25`** (both HTTP and stdio downstreams):
     - Both clients call `tools/list` and `tools/call` (direct tool + `callmux_call` / `callmux_parallel`) concurrently through the same listener instance.
     - Assert Client A sends no `initialize` and receives no `Mcp-Session-Id` header, negotiates `protocolEra === "modern"` and `protocolVersion === "2026-07-28"`, and receives `ttlMs` and `cacheScope` on `server/discover` and `tools/list`.
     - Assert Client B completes `initialize`, receives `Mcp-Session-Id`, stays on `2025-11-25`, and receives responses without `2026-07-28`-only cache hint leakage.
2. **Stdio dual-era negotiation (`CallmuxProxy` + `serveStdio`):**
   - Connect a `2026-07-28` client (`mode: "auto"` / `{ pin: "2026-07-28" }`) and a `2025-11-25` client (`mode: "legacy"`) to separate `CallmuxProxy` instances over `InMemoryTransport` (and stdio fixture), verifying `server/discover`, `tools/list`, and `tools/call` in both eras, plus probe-then-fallback (`server/discover` followed by `initialize`).
3. **Stateless HTTP contract & per-request context:**
   - Verify a `2026-07-28` client can issue `tools/list` and `tools/call` directly without `server/discover` or `initialize` and without creating an entry in `listener.getRuntimeDiagnostics().sessions`.
   - Verify `x-callmux-cwd`, `_meta.callmux.cwd`, `forwardHeaders`, auth (bearer token + RBAC), per-tool `requestBodyMaxBytes`, and client-disconnect abort propagation work on stateless `2026-07-28` requests.
   - Verify `server.listRoots()` is never invoked on `2026-07-28` requests (no push-API error even when a client advertises `roots` capability).
   - Verify invalid/unsupported modern protocol versions return `-32022` (`UnsupportedProtocolVersionError`) from the modern leg rather than falling into the legacy `400 No valid session` path.
4. **Downstream negotiation & `PriorDiscovery`:**
   - `UpstreamManager` with `mode: "auto"` negotiates `2026-07-28` against a modern HTTP/stdio downstream and falls back to `2025-11-25` against a legacy v1 HTTP/stdio downstream (and legacy SSE-only downstream via `connectWithFallback`).
   - Verify a slow-starting modern stdio downstream fixture is still classified `modern` (`2026-07-28`) under the separate protocol probe timeout (and its negotiated era is recorded on `ServerInfo` and logged).
   - Verify `PriorDiscovery` reuse: a second scoped stdio spawn (e.g. second `cwd` on `cwdMode: "session"`) spawns the downstream process once rather than twice.
   - Verify `structuredContent` projection: a non-object `structuredContent` returned by a `2026-07-28` downstream is delivered cleanly to a `2025-11-25` client without schema failure.
5. **Subscriptions scope guard (thin slice):**
   - Verify `server/discover` from callmux does not advertise `tools.listChanged: true` in the thin slice, and a `subscriptions/listen` request asking for `{ toolsListChanged: true }` is acknowledged with an empty `honoredFilter` (rather than promising undelivered events).
   - Verify legacy `2025-11-25` sessions continue to advertise `tools.listChanged: true` and deliver `notifications/tools/list_changed`.

### Existing Suite Regression Gate

- Run the full existing test suite (`npm run build && npm test`) unchanged after wiring `src/mcp-sdk/` to prove zero regressions across `src/callmux.test.ts` (including `/sse` + `/messages`, bridge, cache, response shielding, auth/RBAC, reload drain), `src/cancellation.test.ts`, `src/tool-pagination.test.ts`, `src/tool-prefix.test.ts`, and `src/startup-tools.test.ts`.
