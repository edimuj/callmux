import { createHash } from "node:crypto";
import {
  Server,
  serveStdio,
  setToolsCallHandler,
  setToolsListHandler,
} from "./mcp-sdk/server.js";
import type {
  CallToolResult,
  ProtocolEra,
  StdioServerHandle,
  Tool,
  Transport,
} from "./mcp-sdk/types.js";
import { UpstreamManager } from "./upstream.js";
import { CallCache } from "./cache.js";
import {
  buildMetaTools,
  DEFAULT_TOOL_PREFIX,
  findMetaToolCollisions,
  formatMetaToolCollisionError,
  isMetaGetResultInvocation,
  metaToolName,
  normalizeToolPrefix,
  parseMetaToolOperation,
} from "./meta-tools.js";
import type { BriefSink } from "./fan-out-brief.js";
import {
  handleParallel,
  handleBatch,
  isBriefFanOut,
  handlePipeline,
  handleCall,
  handleSearchTools,
  handleGetResult,
  handleDryRun,
  handleRecipeRun,
  handleRecipeDryRun,
  handleCacheClear,
  handleStatus,
} from "./handlers.js";
import type {
  CallmuxConfig,
  InstanceIdentity,
  ServerConfig,
  ToolCallContext,
} from "./types.js";
import { isOutputFormat, type OutputFormat } from "./output-format.js";
import {
  createResponseStore,
  ResponseStore,
  resolveResponseShieldLimits,
  resolveResponseShieldOptions,
  shieldToolResult,
  toolForResponseShield,
  type ResponseShieldTarget,
} from "./response-store.js";
import { textFirstResultForNonJson } from "./results.js";
import {
  compressToolForExposure,
  schemaCompressionDiagnostics,
} from "./schema-compression.js";
import { VERSION } from "./version.js";

export class CallmuxProxy {
  private stdioHandle: StdioServerHandle | undefined;
  private legacyServer: Server | undefined;
  private unsubscribeToolSuiteChanges: (() => void) | undefined;
  private upstream: UpstreamManager;
  private cache: CallCache;
  private maxConcurrency: number;
  private connectTimeoutMs: number;
  private toolPrefix: string;
  private metaTools: Tool[];
  private allTools: Tool[] = [];
  private instanceIdentity: InstanceIdentity;
  private responseStore: ResponseStore;

  private static buildInstanceId(config: CallmuxConfig): string {
    const serverFingerprint = Object.entries(config.servers)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, server]) => ({
        name,
        ...(CallmuxProxy.fingerprintServerConfig(server)),
      }));
    const fingerprint = {
      serverFingerprint,
      metaOnly: config.metaOnly ?? false,
      exposeMetaTools: config.exposeMetaTools ?? true,
      ...(config.toolPrefix && config.toolPrefix !== DEFAULT_TOOL_PREFIX
        ? { toolPrefix: config.toolPrefix }
        : {}),
      strictStartup: config.strictStartup ?? false,
      cwd: process.cwd(),
    };
    return createHash("sha256")
      .update(JSON.stringify(fingerprint))
      .digest("hex")
      .slice(0, 12);
  }

  private static fingerprintServerConfig(config: ServerConfig): Record<string, unknown> {
    if ("command" in config) {
      return {
        type: "stdio",
        command: config.command,
        args: config.args ?? [],
        cwd: config.cwd,
        tools: config.tools ?? [],
      };
    }

    return {
      type: "http",
      url: config.url,
      transport: config.transport,
      tools: config.tools ?? [],
    };
  }

  constructor(private config: CallmuxConfig) {
    this.toolPrefix = normalizeToolPrefix(config.toolPrefix);
    this.metaTools = buildMetaTools(this.toolPrefix);
    this.upstream = new UpstreamManager(config.callTimeoutMs ?? 180_000);
    this.cache = new CallCache(
      config.cacheTtlSeconds ?? 0,
      config.cachePolicy,
      Object.fromEntries(
        Object.entries(config.servers).map(([name, server]) => [
          name,
          server.cachePolicy,
        ])
      ),
      config.maxCacheEntries ?? 1000,
      config.maxCacheEntryBytes,
      config.maxCacheBytes
    );
    this.maxConcurrency = config.maxConcurrency ?? 20;
    this.connectTimeoutMs = config.connectTimeoutMs ?? 30_000;
    this.responseStore = createResponseStore(config);
    this.instanceIdentity = {
      namespace: process.env.CALLMUX_NAMESPACE,
      instanceId: CallmuxProxy.buildInstanceId(config),
    };
    this.upstream.setInstanceIdentity(this.instanceIdentity);
  }

  private createMcpServer(era: ProtocolEra): Server {
    const server = new Server(
      { name: "callmux", version: VERSION },
      {
        capabilities:
          era === "modern"
            ? { tools: {} }
            : { tools: { listChanged: true } },
      }
    );

    setToolsListHandler(server, async () => ({
      tools: this.currentTools(),
    }));

    setToolsCallHandler(server, async (request, ctx) => {
      const result = await this.handleToolCall(
        request.params.name,
        request.params.arguments,
        { signal: ctx.mcpReq.signal }
      );
      return server.projectCallToolResult(
        result,
        this.advertisedOutputSchemaFor(request.params.name)
      );
    });

    return server;
  }

  private advertisedOutputSchemaFor(name: string): Record<string, unknown> | undefined {
    if (parseMetaToolOperation(name, this.toolPrefix) !== undefined) {
      return undefined;
    }
    const schema = this.currentTools().find((tool) => tool.name === name)?.outputSchema;
    return isRecord(schema) ? schema : undefined;
  }

  /** Connect to all downstream servers and build the tool list. Does not bind a client transport. */
  async connectUpstreams(): Promise<void> {
    const connections = await this.upstream.connect(
      this.config.servers,
      {
        maxConcurrency: this.maxConcurrency,
        connectTimeoutMs: this.connectTimeoutMs,
        reconnectPolicy: this.config.reconnectPolicy,
        sessionCwdIdleTtlSeconds: this.config.sessionCwdIdleTtlSeconds,
        maxScopedClients: this.config.maxScopedClients,
        maxScopedClientsPerServer: this.config.maxScopedClientsPerServer,
        fileReferenceRoots: this.config.fileReferenceRoots,
        strictStartup: this.config.strictStartup ?? false,
      }
    );

    const upstreamTools = this.upstream.getTools();
    const collisions = findMetaToolCollisions(upstreamTools, this.toolPrefix);
    if (collisions.length > 0) {
      await this.upstream.close().catch(() => undefined);
      throw new Error(formatMetaToolCollisionError(collisions, this.toolPrefix));
    }

    const proxiedTools = upstreamTools.map(({ qualifiedName, tool }) => ({
      ...tool,
      name: qualifiedName,
    }));

    const totalTools = proxiedTools.length;
    const serverCount = connections.length;

    const exposeMetaTools = this.config.exposeMetaTools ?? true;
    if (this.config.metaOnly) {
      this.allTools = exposeMetaTools ? [...this.metaTools] : [];
      process.stderr.write(
        `[callmux] Meta-only mode: ${this.metaTools.length} meta-tools (${totalTools} tools available via ${metaToolName("call", this.toolPrefix)}/${metaToolName("parallel", this.toolPrefix)}/${metaToolName("batch", this.toolPrefix)} from ${serverCount} server(s))\n`
      );
    } else if (!exposeMetaTools) {
      this.allTools = [...proxiedTools];
      process.stderr.write(
        `[callmux] Proxying ${totalTools} tools from ${serverCount} server(s); meta-tools hidden\n`
      );
    } else {
      this.allTools = [...proxiedTools, ...this.metaTools];
      process.stderr.write(
        `[callmux] Proxying ${totalTools} tools from ${serverCount} server(s) + ${this.metaTools.length} meta-tools\n`
      );
    }
  }

  async start(transport: Transport): Promise<void> {
    await this.connectUpstreams();
    await this.stdioHandle?.close();
    this.legacyServer = undefined;
    this.stdioHandle = serveStdio(
      (ctx) => {
        const server = this.createMcpServer(ctx.era);
        if (ctx.era === "legacy") {
          this.legacyServer = server;
        }
        return server;
      },
      { legacy: "serve", transport }
    );
    // Listener mode shares this proxy's upstream but notifies its own sessions;
    // only the directly connected (stdio) legacy server is notified here.
    this.unsubscribeToolSuiteChanges?.();
    this.unsubscribeToolSuiteChanges = this.upstream.subscribeToolSuiteChanges(() => {
      void this.legacyServer?.sendToolListChanged().catch(() => undefined);
    });
  }

  /** Shared state accessors for listener mode */
  getUpstream(): UpstreamManager { return this.upstream; }
  getCache(): CallCache { return this.cache; }
  getResponseStore(): ResponseStore { return this.responseStore; }
  getMaxConcurrency(): number { return this.maxConcurrency; }
  getTools(): Tool[] { return this.currentTools(); }
  getConfig(): CallmuxConfig { return this.config; }
  getToolPrefix(): string { return this.toolPrefix; }

  private currentTools(): Tool[] {
    const exposeMetaTools = this.config.exposeMetaTools ?? true;
    const metaTools = exposeMetaTools
      ? this.metaTools.map((tool) =>
          compressToolForExposure(tool, this.config.schemaCompression)
        )
      : [];
    if (this.config.metaOnly) return metaTools;
    const proxiedTools: Tool[] = [];
    for (const { qualifiedName, server, tool } of this.upstream.getTools()) {
      if (parseMetaToolOperation(qualifiedName, this.toolPrefix) !== undefined) {
        process.stderr.write(
          `[callmux] Skipping downstream tool "${qualifiedName}" from server "${server}": collides with meta-tool under toolPrefix "${this.toolPrefix}"\n`
        );
        continue;
      }
      const serverCfg = this.config.servers[server];
      const eager = serverCfg?.alwaysLoad;
      const base = eager?.includes(tool.name)
        ? { ...tool, name: qualifiedName, _meta: { ...tool._meta, "anthropic/alwaysLoad": true } }
        : { ...tool, name: qualifiedName };
      proxiedTools.push(
        compressToolForExposure(
          toolForResponseShield(base, this.config, { tool: tool.name, server }),
          this.config.schemaCompression,
          serverCfg?.schemaCompression
        )
      );
    }
    return [...proxiedTools, ...metaTools];
  }

  private schemaCompressionDiagnostics() {
    const upstream = this.upstream as UpstreamManager & {
      getTools?: () => Array<{ qualifiedName: string; server: string; tool: Tool }>;
    };
    const downstreamTools = typeof upstream.getTools === "function"
      ? upstream.getTools()
      : [];
    return schemaCompressionDiagnostics(this.config, [
      ...downstreamTools.map(({ qualifiedName, server, tool }) => ({
        server,
        tool: { ...tool, name: qualifiedName },
      })),
      ...this.metaTools.map((tool) => ({ tool })),
    ]);
  }

  private async handleToolCall(
    name: string,
    args?: Record<string, unknown>,
    context?: ToolCallContext
  ): Promise<CallToolResult> {
    // Meta-tools
    switch (parseMetaToolOperation(name, this.toolPrefix)) {
      case "parallel":
        return this.shieldFanOut(
          name,
          args,
          await handleParallel(
            this.upstream,
            this.cache,
            args,
            this.maxConcurrency,
            context,
            this.config.outputFormat,
            this.briefSink(name)
          )
        );

      case "batch":
        return this.shieldFanOut(
          name,
          args,
          await handleBatch(
            this.upstream,
            this.cache,
            args,
            this.maxConcurrency,
            context,
            this.config.outputFormat,
            this.briefSink(name)
          )
        );

      case "pipeline":
        return this.shieldResult(
          { tool: name },
          await handlePipeline(
            this.upstream,
            this.cache,
            args,
            context,
            this.config.outputFormat
          ),
          this.outputFormatFor(args)
        );

      case "call":
        if (isMetaGetResultInvocation(args, this.toolPrefix)) {
          return this.finalizeOutputFormat(handleGetResult(
            this.responseStore,
            args.arguments,
            this.outputFormatFor(args)
          ), this.outputFormatFor(args));
        }
        return this.shieldResult(
          this.responseShieldTarget(name, args),
          await handleCall(
            this.upstream,
            this.cache,
            args,
            context,
            this.config.outputFormat,
            this.toolPrefix
          ),
          this.outputFormatFor(args)
        );

      case "search_tools":
        return this.finalizeOutputFormat(handleSearchTools(
          this.upstream,
          this.config.descriptionMaxLength,
          args,
          this.config.outputFormat
        ), this.outputFormatFor(args));

      case "get_result":
        return this.finalizeOutputFormat(handleGetResult(
          this.responseStore,
          args,
          this.config.outputFormat
        ), this.outputFormatFor(args));

      case "cache_clear":
        return this.finalizeOutputFormat(handleCacheClear(
          this.cache,
          args
        ), this.outputFormatFor(args));

      case "dry_run":
        return this.finalizeOutputFormat(await handleDryRun(
          this.upstream,
          this.cache,
          args,
          context,
          this.config.outputFormat
        ), this.outputFormatFor(args));

      case "recipe_run":
        return this.shieldResult(
          { tool: name },
          await handleRecipeRun(
            this.upstream,
            this.cache,
            this.config.recipes,
            args,
            this.maxConcurrency,
            context,
            this.config.outputFormat,
            this.toolPrefix
          ),
          this.outputFormatFor(args)
        );

      case "recipe_dry_run":
        return this.finalizeOutputFormat(await handleRecipeDryRun(
          this.upstream,
          this.cache,
          this.config.recipes,
          args,
          context,
          this.config.outputFormat
        ), this.outputFormatFor(args));

      case "status":
        return this.finalizeOutputFormat(handleStatus(
          this.upstream,
          this.cache,
          this.maxConcurrency,
          this.config.metaOnly ?? false,
          this.config.descriptionMaxLength,
          this.instanceIdentity,
          args,
          undefined,
          this.config.recipes,
          this.responseStore,
          this.config.outputFormat,
          this.schemaCompressionDiagnostics(),
          this.toolPrefix
        ), this.outputFormatFor(args));
    }

    const target = this.responseShieldTarget(name, args);
    const maybePrepare = this.upstream as UpstreamManager & {
      prepareToolCall?: UpstreamManager["prepareToolCall"];
    };
    const prepared = typeof maybePrepare.prepareToolCall === "function"
      ? await maybePrepare.prepareToolCall(name, args, undefined, { context })
      : undefined;
    if (prepared && "error" in prepared) return prepared.error;
    const cacheArgs = prepared?.resolvedArguments ?? args;
    const cacheServer = prepared?.server;

    // Proxied tool — check cache after resolving file references
    const maybeScoped = this.upstream as UpstreamManager & {
      cacheScopeForCall?: UpstreamManager["cacheScopeForCall"];
    };
    const cacheScope = typeof maybeScoped.cacheScopeForCall === "function"
      ? maybeScoped.cacheScopeForCall(name, cacheServer, context)
      : undefined;
    // When we have a prepared resolution, reuse it via callPrepared so we don't
    // resolve arguments (and re-scan first-pass $file output for further refs) a
    // second time inside callTool; fall back to callTool for harnesses whose
    // upstream lacks prepareToolCall.
    const { result } = await this.cache.getOrLoad(
      {
        tool: name,
        args: cacheArgs,
        server: cacheServer,
        scope: cacheScope,
        annotations: prepared?.annotations,
        signal: context?.signal,
      },
      (operationSignal) => {
        const { signal: _ignored, ...contextWithoutSignal } = context ?? {};
        const operationContext = {
          ...contextWithoutSignal,
          ...(operationSignal ? { signal: operationSignal } : {}),
        };
        return prepared
        ? this.upstream.callPrepared(prepared, {
            ...operationContext,
            retryOnReconnect: this.cache.isSafeToRetry(
              name,
              cacheServer,
              prepared.annotations
            ),
          })
        : this.upstream.callTool(name, cacheArgs, cacheServer, {
            ...operationContext,
            retryOnReconnect: this.cache.isSafeToRetry(name, cacheServer),
          });
      }
    );
    return this.shieldResult(target, result);
  }

  private responseShieldTarget(
    tool: string,
    args?: Record<string, unknown>
  ): ResponseShieldTarget {
    if (parseMetaToolOperation(tool, this.toolPrefix) === "call" && args && typeof args.tool === "string") {
      const server = typeof args.server === "string" ? args.server : undefined;
      const resolved = this.upstream.resolveServer(args.tool, server);
      if (resolved && !("error" in resolved)) {
        return { tool: resolved.actualName, server: resolved.server };
      }
      return { tool: args.tool, ...(server ? { server } : {}) };
    }

    const separatorIndex = tool.indexOf("__");
    if (separatorIndex > 0) {
      return {
        tool: tool.slice(separatorIndex + 2),
        server: tool.slice(0, separatorIndex),
      };
    }

    const maybeResolvable = this.upstream as UpstreamManager & {
      resolveServer?: UpstreamManager["resolveServer"];
    };
    if (typeof maybeResolvable.resolveServer !== "function") {
      return { tool };
    }

    const resolved = maybeResolvable.resolveServer(tool);
    if (resolved && !("error" in resolved)) {
      return { tool: resolved.actualName, server: resolved.server };
    }

    return { tool };
  }

  private briefSink(tool: string): BriefSink {
    return {
      retain: (stored, result) => this.responseStore.store(stored, result)?.ref,
      limits: resolveResponseShieldLimits(this.config, { tool }),
      toolPrefix: this.toolPrefix,
    };
  }

  private shieldFanOut(
    name: string,
    args: Record<string, unknown> | undefined,
    result: CallToolResult
  ): CallToolResult {
    const outputFormat = this.outputFormatFor(args);
    return isBriefFanOut(args)
      ? this.finalizeOutputFormat(result, outputFormat)
      : this.shieldResult({ tool: name }, result, outputFormat);
  }

  private shieldResult(
    target: ResponseShieldTarget,
    result: CallToolResult,
    outputFormat?: OutputFormat
  ): CallToolResult {
    const effectiveOutputFormat = outputFormat ?? this.config.outputFormat;
    return this.finalizeOutputFormat(shieldToolResult(
      this.responseStore,
      target,
      result,
      {
        ...resolveResponseShieldOptions(this.config, target),
        outputFormat: effectiveOutputFormat,
        toolPrefix: this.toolPrefix,
      }
    ), effectiveOutputFormat);
  }

  private finalizeOutputFormat(
    result: CallToolResult,
    outputFormat?: OutputFormat
  ): CallToolResult {
    if (outputFormat === undefined || outputFormat === "json") return result;
    return textFirstResultForNonJson(result);
  }

  private outputFormatFor(args: unknown): OutputFormat | undefined {
    return isRecord(args) && isOutputFormat(args.outputFormat)
      ? args.outputFormat
      : this.config.outputFormat;
  }

  async close(): Promise<void> {
    this.unsubscribeToolSuiteChanges?.();
    this.unsubscribeToolSuiteChanges = undefined;
    this.legacyServer = undefined;
    await this.upstream.close();
    await this.stdioHandle?.close();
    this.stdioHandle = undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
