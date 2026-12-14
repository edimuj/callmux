import { isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import type { CallToolResult, Tool } from "./mcp-sdk/types.js";
import type { PreparedToolCall, UpstreamManager } from "./upstream.js";
import type { CallCache } from "./cache.js";
import type { ResponseStore } from "./response-store.js";
import { briefFanOutResult, type BriefSink, type FanOutPayload } from "./fan-out-brief.js";
import type { SchemaCompressionDiagnostics } from "./schema-compression.js";
import { errorResult, jsonResult } from "./results.js";
import type {
  ParallelCall,
  BatchItem,
  PipelineStep,
  InstanceIdentity,
  RecipeConfig,
  ToolCallContext,
  ListenerRuntimeDiagnostics,
} from "./types.js";
import {
  formatToolText,
  isOutputFormat,
  type OutputFormat,
} from "./output-format.js";
import { DEFAULT_TOOL_PREFIX, metaToolName } from "./meta-tools.js";
import { stableValue } from "./tool-list.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isToolErrorResult(value: unknown): value is CallToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

function successResult(
  payload: Record<string, unknown>,
  outputFormat?: OutputFormat
): CallToolResult {
  return jsonResult(payload, { outputFormat });
}

function extractText(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function hasRichMcpResultData(result: CallToolResult): boolean {
  if (result.structuredContent !== undefined || result._meta !== undefined) {
    return true;
  }
  if (result.content.length !== 1) return true;

  const only = result.content[0];
  if (only.type !== "text") return true;
  // Content annotations and extension metadata are part of the MCP result and
  // must survive fan-out normalization rather than being flattened to a string.
  return only.annotations !== undefined || only._meta !== undefined;
}

function unwrapResult(result: CallToolResult): unknown {
  const text = extractText(result);
  if (hasRichMcpResultData(result)) return result;
  if (result.isError) return { error: text, isError: true };
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function formatResultIfStructured(
  result: CallToolResult,
  outputFormat?: OutputFormat
): CallToolResult {
  if (result.isError || outputFormat === undefined || outputFormat === "json") {
    return result;
  }

  if (result.structuredContent !== undefined) {
    return {
      ...result,
      content: [
        {
          type: "text",
          text: formatToolText(result.structuredContent, { format: outputFormat }),
        },
      ],
    };
  }

  try {
    const parsed = JSON.parse(extractText(result));
    return {
      ...result,
      content: [
        { type: "text", text: formatToolText(parsed, { format: outputFormat }) },
      ],
    };
  } catch {
    return result;
  }
}

function cacheScopeForCall(
  upstream: UpstreamManager,
  tool: string,
  server: string | undefined,
  context?: ToolCallContext
): string | undefined {
  const maybeScoped = upstream as UpstreamManager & {
    cacheScopeForCall?: (
      toolName: string,
      serverHint?: string,
      context?: ToolCallContext
    ) => string | undefined;
  };
  return typeof maybeScoped.cacheScopeForCall === "function"
    ? maybeScoped.cacheScopeForCall(tool, server, context)
    : context?.cwd;
}

function resolveMapping(text: string, expr: string): unknown {
  const resolved = resolveMappingWithDiagnostics(text, expr);
  return resolved.matched ? resolved.value : undefined;
}

function resolveMappingWithDiagnostics(
  text: string,
  expr: string
): { matched: true; value: unknown } | { matched: false; reason: string } {
  if (expr === "$text") return { matched: true, value: text };

  if (expr === "$json" || expr.startsWith("$json.")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { matched: false, reason: "previous_result_not_json" };
    }

    if (expr === "$json") return { matched: true, value: parsed };

    const path = expr.slice(6).split(".");
    let current: unknown = parsed;
    for (const key of path) {
      if (current == null || typeof current !== "object" || !(key in current)) {
        return { matched: false, reason: "path_not_found" };
      }
      current = (current as Record<string, unknown>)[key];
    }
    return { matched: true, value: current };
  }

  return { matched: true, value: expr };
}

function validateConcurrency(maxConcurrency: number): CallToolResult | null {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    return errorResult(
      "invalid_arguments",
      "maxConcurrency must be a positive integer",
      { maxConcurrency }
    );
  }

  return null;
}

function validateToolName(
  value: unknown,
  field: string
): string | CallToolResult {
  if (typeof value !== "string" || value.trim().length === 0) {
    return errorResult("invalid_arguments", `${field} must be a non-empty string`, {
      field,
    });
  }

  return value;
}

function validatePositiveInteger(
  value: unknown,
  field: string,
  max: number
): number | undefined | CallToolResult {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return errorResult("invalid_arguments", `${field} must be a positive integer`, {
      field,
    });
  }
  if (value > max) {
    return errorResult("invalid_arguments", `${field} must be <= ${max}`, {
      field,
      max,
    });
  }
  return value;
}

function validateTimeoutMs(
  value: unknown,
  field: string
): number | undefined | CallToolResult {
  return validatePositiveInteger(value, field, Number.MAX_SAFE_INTEGER);
}

function validateCwd(
  value: unknown,
  field: string
): string | undefined | CallToolResult {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    return errorResult("invalid_arguments", `${field} must be a non-empty absolute path`, {
      field,
    });
  }
  const cwd = value.trim();
  if (!isAbsolute(cwd)) {
    return errorResult("invalid_arguments", `${field} must be an absolute path`, {
      field,
    });
  }
  return cwd;
}

function resolveOutputFormat(
  args: unknown,
  defaultOutputFormat?: OutputFormat
): OutputFormat | undefined | CallToolResult {
  if (!isRecord(args) || args.outputFormat === undefined) return defaultOutputFormat;
  if (isOutputFormat(args.outputFormat)) return args.outputFormat;
  return errorResult(
    "invalid_arguments",
    'outputFormat must be "json", "toon", or "auto"',
    { field: "outputFormat" }
  );
}

/**
 * detail:"brief" resolves to the sink that shapes it; "full"/absent to undefined.
 * Checked before any downstream call runs: brief must never execute calls
 * whose results it then could not make retrievable.
 */
function resolveBriefSink(
  args: unknown,
  sink: BriefSink | undefined
): BriefSink | undefined | CallToolResult {
  if (!isRecord(args) || args.detail === undefined || args.detail === "full") return undefined;
  if (args.detail !== "brief") {
    return errorResult("invalid_arguments", 'detail must be "full" or "brief"', {
      field: "detail",
    });
  }
  if (!sink) {
    return errorResult(
      "invalid_arguments",
      'detail "brief" needs the callmux result store, which is unavailable here; use detail "full"',
      { field: "detail" }
    );
  }
  return sink;
}

/**
 * Brief fan-out output is already shaped, bounded, and retained by
 * briefFanOutResult. Callers must not run the generic response shield over it.
 */
export function isBriefFanOut(args: unknown): boolean {
  return isRecord(args) && args.detail === "brief";
}

function contextWithCallOverrides(
  context: ToolCallContext | undefined,
  overrides: { timeoutMs?: number; cwd?: string }
): ToolCallContext | undefined {
  if (overrides.timeoutMs === undefined && overrides.cwd === undefined) return context;
  return {
    ...context,
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
    ...(overrides.cwd !== undefined ? { cwd: overrides.cwd } : {}),
  };
}

function contextWithSafeRetry(
  cache: CallCache,
  tool: string,
  server: string | undefined,
  context: ToolCallContext | undefined,
  annotations?: PreparedToolCall["annotations"]
): ToolCallContext {
  return {
    ...(context ?? {}),
    retryOnReconnect: cache.isSafeToRetry(tool, server, annotations),
  };
}

function contextWithSignal(
  context: ToolCallContext | undefined,
  signal: AbortSignal | undefined
): ToolCallContext | undefined {
  const { signal: _ignored, ...withoutSignal } = context ?? {};
  if (Object.keys(withoutSignal).length === 0 && !signal) return undefined;
  return {
    ...withoutSignal,
    ...(signal ? { signal } : {}),
  };
}

interface ResolvedCall {
  args: Record<string, unknown> | undefined;
  server: string | undefined;
  // Present when prepareToolCall ran; lets callers reuse the resolution via
  // callPrepared() instead of triggering a second prepare inside callTool.
  preparedCall?: PreparedToolCall;
}

async function prepareResolvedCacheKey(
  upstream: UpstreamManager,
  tool: string,
  args: Record<string, unknown> | undefined,
  server: string | undefined,
  context?: ToolCallContext,
  opaqueArgumentKeys?: ReadonlySet<string>
): Promise<ResolvedCall | CallToolResult> {
  const maybePrepare = upstream as UpstreamManager & {
    prepareToolCall?: (
      toolName: string,
      args?: Record<string, unknown>,
      serverHint?: string,
      options?: {
        context?: ToolCallContext;
        opaqueArgumentKeys?: ReadonlySet<string>;
      }
    ) => ReturnType<UpstreamManager["prepareToolCall"]>;
  };
  if (typeof maybePrepare.prepareToolCall !== "function") {
    return { args, server };
  }

  const prepared = await maybePrepare.prepareToolCall(
    tool,
    args,
    server,
    context || (opaqueArgumentKeys && opaqueArgumentKeys.size > 0)
      ? {
          ...(context ? { context } : {}),
          ...(opaqueArgumentKeys && opaqueArgumentKeys.size > 0
            ? { opaqueArgumentKeys }
            : {}),
        }
      : undefined
  );
  if ("error" in prepared) return prepared.error;
  return {
    args: prepared.resolvedArguments,
    server: prepared.server,
    preparedCall: prepared,
  };
}

/**
 * Invoke an already-resolved call, reusing prepareToolCall's work when present
 * and falling back to the full callTool path for harnesses that lack it.
 */
function invokeResolved(
  upstream: UpstreamManager,
  tool: string,
  resolved: ResolvedCall,
  context: ToolCallContext | undefined
): Promise<CallToolResult> {
  // Reuse the prepared resolution when the upstream exposes callPrepared;
  // fall back to callTool for harnesses/mocks that only implement callTool.
  if (resolved.preparedCall && typeof upstream.callPrepared === "function") {
    return upstream.callPrepared(resolved.preparedCall, context, resolved.server);
  }
  return upstream.callTool(tool, resolved.args, resolved.server, context);
}

const TEXT_ARGUMENT_FIELDS = new Set([
  "body",
  "description",
  "comment",
  "text",
  "content",
]);

function suspiciousJsonMappingLiteral(value: string): boolean {
  return value === "$json" || value.startsWith("$json.");
}

function pathFieldName(path: string): string | undefined {
  const segment = path.split(".").at(-1);
  if (!segment) return undefined;
  const bracket = segment.indexOf("[");
  return bracket === -1 ? segment : segment.slice(0, bracket);
}

function collectArgumentWarnings(
  value: unknown,
  path = "arguments"
): Array<Record<string, unknown>> {
  const warnings: Array<Record<string, unknown>> = [];

  const visit = (current: unknown, currentPath: string) => {
    if (typeof current === "string") {
      if (suspiciousJsonMappingLiteral(current)) {
        warnings.push({
          code: "literal_json_mapping",
          canonicalCode: "literal_mapping_expression_in_arguments",
          path: currentPath,
          message:
            "`$json` is a pipeline inputMapping expression, not a downstream argument file reference.",
          recommendation:
            "Move `$json`/`$json.path` to a pipeline inputMapping entry, or use `$file`/`$text` for literal string fields.",
        });
      }
      return;
    }

    const fieldName = pathFieldName(currentPath);
    if (
      fieldName &&
      TEXT_ARGUMENT_FIELDS.has(fieldName) &&
      (Array.isArray(current) || isRecord(current))
    ) {
      warnings.push({
        code: "structured_text_field",
        canonicalCode: "structured_value_for_likely_text_field",
        path: currentPath,
        message:
          `Argument field "${fieldName}" resolved to ${Array.isArray(current) ? "an array" : "an object"}, but this field usually expects a string.`,
        recommendation:
          "Use `$file` or `$text` for markdown/text bodies. Reserve `$jsonFile`/`$yamlFile` for structured payload fields.",
      });
    }

    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${currentPath}[${index}]`));
      return;
    }

    if (isRecord(current)) {
      for (const [key, nested] of Object.entries(current)) {
        visit(nested, `${currentPath}.${key}`);
      }
    }
  };

  visit(value, path);
  return warnings;
}

function validateArgumentsObject(
  value: unknown,
  field: string
): Record<string, unknown> | undefined | CallToolResult {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    return errorResult("invalid_arguments", `${field} must be an object`, {
      field,
    });
  }

  return value;
}

/** Input property names a tool declares, or undefined when the schema is unknown. */
type InputPropertyLookup = (
  tool: string,
  server: string | undefined
) => ReadonlySet<string> | undefined;

function inputPropertyLookup(upstream: UpstreamManager): InputPropertyLookup {
  const withDefinitions = upstream as UpstreamManager & {
    getToolDefinition?: (toolName: string, serverHint?: string) => Tool | undefined;
  };
  return (tool, server) => {
    if (typeof withDefinitions.getToolDefinition !== "function") return undefined;
    const properties = withDefinitions.getToolDefinition(tool, server)?.inputSchema?.properties;
    return isRecord(properties) ? new Set(Object.keys(properties)) : undefined;
  };
}

/** Keys that route a call; they are never downstream arguments of a flat container. */
const ROUTING_KEYS: ReadonlySet<string> = new Set(["tool", "server", "arguments"]);

/**
 * Auto-wrap a flat argument object that is missing the `{arguments}` wrapper.
 * The common mental model is "a list of arg objects" — when a caller writes
 * `{tool, foo, bar}` instead of `{tool, arguments: {foo, bar}}`, lift every key
 * except the reserved meta-level keys into `arguments`.
 *
 * A reserved override key (cwd, timeoutMs, ...) in a flat container stays a
 * callmux override; when the target tool also declares that input property it
 * is forwarded too, so a flat call never silently drops a downstream argument.
 * A container that has `arguments` plus any non-reserved key is rejected: those
 * keys would otherwise be dropped.
 *
 * `wrapEmpty` controls the no-lift case: batch requires `arguments` (so an item
 * with only reserved keys still yields `arguments: {}`); parallel/pipeline/call
 * treat `arguments` as optional (so a bare `{tool: "x"}` stays argument-less).
 */
function liftFlatArguments(
  container: Record<string, unknown>,
  reserved: ReadonlySet<string>,
  wrapEmpty: boolean,
  field: string,
  declared?: ReadonlySet<string>
): { source: unknown; wrapped: boolean } | CallToolResult {
  if ("arguments" in container) {
    const strayKeys = Object.keys(container).filter(
      (key) => key !== "arguments" && !reserved.has(key)
    );
    if (strayKeys.length > 0) {
      return errorResult(
        "invalid_arguments",
        `${field} mixes "arguments" with other keys (${strayKeys.join(", ")}); put downstream arguments inside "arguments" or drop the wrapper`,
        { field, unexpectedKeys: strayKeys }
      );
    }
    return { source: container.arguments, wrapped: false };
  }
  const lifted: Record<string, unknown> = {};
  let any = false;
  for (const [key, value] of Object.entries(container)) {
    if (reserved.has(key)) {
      if (ROUTING_KEYS.has(key) || !declared?.has(key)) continue;
    }
    lifted[key] = value;
    any = true;
  }
  if (!any && !wrapEmpty) return { source: undefined, wrapped: false };
  return { source: lifted, wrapped: true };
}

const BATCH_RESERVED_KEYS: ReadonlySet<string> = new Set(["cwd", "timeoutMs"]);

const PARALLEL_RESERVED_KEYS: ReadonlySet<string> = new Set([
  "tool",
  "server",
  "arguments",
  "timeoutMs",
  "cwd",
]);

const PIPELINE_RESERVED_KEYS: ReadonlySet<string> = new Set([
  "tool",
  "server",
  "arguments",
  "timeoutMs",
  "cwd",
  "inputMapping",
  "onMappingMissing",
]);

const CALL_RESERVED_KEYS: ReadonlySet<string> = new Set([
  "tool",
  "server",
  "arguments",
  "timeoutMs",
  "cwd",
  "forceReconnect",
  "outputFormat",
]);

function validateParallelArgs(
  args: unknown,
  inputProperties?: InputPropertyLookup
): { calls: ParallelCall[]; autoWrappedCalls?: number } | CallToolResult {
  if (!isRecord(args) || !Array.isArray(args.calls)) {
    return errorResult("invalid_arguments", `"calls" must be an array`, {
      field: "calls",
    });
  }

  const calls: ParallelCall[] = [];
  let autoWrappedCalls = 0;
  for (let index = 0; index < args.calls.length; index++) {
    const call = args.calls[index];
    if (!isRecord(call)) {
      return errorResult("invalid_arguments", `calls[${index}] must be an object`, {
        field: `calls[${index}]`,
      });
    }

    const tool = validateToolName(call.tool, `calls[${index}].tool`);
    if (typeof tool !== "string") return tool;

    const server =
      call.server === undefined
        ? undefined
        : validateToolName(call.server, `calls[${index}].server`);
    if (server !== undefined && typeof server !== "string") return server;

    // Auto-wrap a flat call ({tool, foo, bar}) into {tool, arguments: {foo, bar}}.
    // Without this the stray keys are silently dropped and the tool runs with no
    // arguments. arguments is optional here, so a bare {tool} stays argument-less.
    const lifted = liftFlatArguments(
      call,
      PARALLEL_RESERVED_KEYS,
      false,
      `calls[${index}]`,
      inputProperties?.(tool, typeof server === "string" ? server : undefined)
    );
    if (isToolErrorResult(lifted)) return lifted;
    if (lifted.wrapped) autoWrappedCalls++;
    const parsedArgs = validateArgumentsObject(
      lifted.source,
      `calls[${index}].arguments`
    );
    if (parsedArgs !== undefined && !isRecord(parsedArgs)) return parsedArgs;
    const timeoutMs = validateTimeoutMs(call.timeoutMs, `calls[${index}].timeoutMs`);
    if (timeoutMs !== undefined && typeof timeoutMs !== "number") return timeoutMs;
    const cwd = validateCwd(call.cwd, `calls[${index}].cwd`);
    if (cwd !== undefined && typeof cwd !== "string") return cwd;

    calls.push({
      tool,
      ...(typeof server === "string" ? { server } : {}),
      ...(parsedArgs ? { arguments: parsedArgs } : {}),
      ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      ...(typeof cwd === "string" ? { cwd } : {}),
    });
  }

  return { calls, ...(autoWrappedCalls > 0 ? { autoWrappedCalls } : {}) };
}

function validateBatchArgs(
  args: unknown,
  inputProperties?: InputPropertyLookup
): { server?: string; tool: string; items: BatchItem[]; timeoutMs?: number; cwd?: string; autoWrappedItems?: number } | CallToolResult {
  if (!isRecord(args) || !Array.isArray(args.items)) {
    return errorResult("invalid_arguments", `"items" must be an array`, {
      field: "items",
    });
  }

  const tool = validateToolName(args.tool, "tool");
  if (typeof tool !== "string") return tool;

  const server =
    args.server === undefined ? undefined : validateToolName(args.server, "server");
  if (server !== undefined && typeof server !== "string") return server;
  const timeoutMs = validateTimeoutMs(args.timeoutMs, "timeoutMs");
  if (timeoutMs !== undefined && typeof timeoutMs !== "number") return timeoutMs;
  const cwd = validateCwd(args.cwd, "cwd");
  if (cwd !== undefined && typeof cwd !== "string") return cwd;

  const items: BatchItem[] = [];
  let autoWrappedItems = 0;
  const declared = inputProperties?.(tool, typeof server === "string" ? server : undefined);
  for (let index = 0; index < args.items.length; index++) {
    const item = args.items[index];
    if (!isRecord(item)) {
      return errorResult("invalid_arguments", `items[${index}] must be an object`, {
        field: `items[${index}]`,
      });
    }

    // Auto-wrap a flat argument object that is missing the {arguments} wrapper —
    // items: [{foo, bar}] becomes items: [{arguments: {foo, bar}}]. Reserved
    // per-item keys (cwd, timeoutMs) stay at the item level. arguments is
    // required for a batch item, so wrapEmpty is true.
    const lifted = liftFlatArguments(
      item,
      BATCH_RESERVED_KEYS,
      true,
      `items[${index}]`,
      declared
    );
    if (isToolErrorResult(lifted)) return lifted;
    if (lifted.wrapped) autoWrappedItems++;

    const parsedArgs = validateArgumentsObject(lifted.source, `items[${index}].arguments`);
    if (!parsedArgs || !isRecord(parsedArgs)) {
      return parsedArgs ?? errorResult(
        "invalid_arguments",
        `items[${index}].arguments must be an object`,
        { field: `items[${index}].arguments` }
      );
    }
    const itemTimeoutMs = validateTimeoutMs(item.timeoutMs, `items[${index}].timeoutMs`);
    if (itemTimeoutMs !== undefined && typeof itemTimeoutMs !== "number") {
      return itemTimeoutMs;
    }
    const itemCwd = validateCwd(item.cwd, `items[${index}].cwd`);
    if (itemCwd !== undefined && typeof itemCwd !== "string") {
      return itemCwd;
    }

    items.push({
      arguments: parsedArgs,
      ...(typeof itemTimeoutMs === "number" ? { timeoutMs: itemTimeoutMs } : {}),
      ...(typeof itemCwd === "string" ? { cwd: itemCwd } : {}),
    });
  }

  return {
    tool,
    items,
    ...(autoWrappedItems > 0 ? { autoWrappedItems } : {}),
    ...(typeof server === "string" ? { server } : {}),
    ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
  };
}

function validatePipelineArgs(
  args: unknown,
  inputProperties?: InputPropertyLookup
): { steps: PipelineStep[]; autoWrappedSteps?: number } | CallToolResult {
  if (!isRecord(args) || !Array.isArray(args.steps)) {
    return errorResult("invalid_arguments", `"steps" must be an array`, {
      field: "steps",
    });
  }

  if (args.steps.length === 0) {
    return errorResult("invalid_arguments", `"steps" must contain at least one step`, {
      field: "steps",
    });
  }

  const steps: PipelineStep[] = [];
  let autoWrappedSteps = 0;
  for (let index = 0; index < args.steps.length; index++) {
    const step = args.steps[index];
    if (!isRecord(step)) {
      return errorResult("invalid_arguments", `steps[${index}] must be an object`, {
        field: `steps[${index}]`,
      });
    }

    const tool = validateToolName(step.tool, `steps[${index}].tool`);
    if (typeof tool !== "string") return tool;

    const server =
      step.server === undefined
        ? undefined
        : validateToolName(step.server, `steps[${index}].server`);
    if (server !== undefined && typeof server !== "string") return server;

    // Auto-wrap a flat step ({tool, foo, bar}) into {tool, arguments: {foo, bar}}.
    // inputMapping/onMappingMissing are reserved, so a step that only carries a
    // mapping is left argument-less rather than wrapped.
    const lifted = liftFlatArguments(
      step,
      PIPELINE_RESERVED_KEYS,
      false,
      `steps[${index}]`,
      inputProperties?.(tool, typeof server === "string" ? server : undefined)
    );
    if (isToolErrorResult(lifted)) return lifted;
    if (lifted.wrapped) autoWrappedSteps++;
    const parsedArgs = validateArgumentsObject(
      lifted.source,
      `steps[${index}].arguments`
    );
    if (parsedArgs !== undefined && !isRecord(parsedArgs)) return parsedArgs;
    const timeoutMs = validateTimeoutMs(step.timeoutMs, `steps[${index}].timeoutMs`);
    if (timeoutMs !== undefined && typeof timeoutMs !== "number") return timeoutMs;
    const cwd = validateCwd(step.cwd, `steps[${index}].cwd`);
    if (cwd !== undefined && typeof cwd !== "string") return cwd;

    let inputMapping: Record<string, string> | undefined;
    if (step.inputMapping !== undefined) {
      if (!isRecord(step.inputMapping)) {
        return errorResult(
          "invalid_arguments",
          `steps[${index}].inputMapping must be an object of string expressions`,
          { field: `steps[${index}].inputMapping` }
        );
      }

      const entries = Object.entries(step.inputMapping);
      if (!entries.every(([, value]) => typeof value === "string")) {
        return errorResult(
          "invalid_arguments",
          `steps[${index}].inputMapping must be an object of string expressions`,
          { field: `steps[${index}].inputMapping` }
        );
      }

      inputMapping = Object.fromEntries(entries) as Record<string, string>;
    }

    let onMappingMissing: "continue" | "fail" | undefined;
    if (step.onMappingMissing !== undefined) {
      if (step.onMappingMissing !== "continue" && step.onMappingMissing !== "fail") {
        return errorResult(
          "invalid_arguments",
          `steps[${index}].onMappingMissing must be "continue" or "fail"`,
          { field: `steps[${index}].onMappingMissing` }
        );
      }
      onMappingMissing = step.onMappingMissing;
    }

    steps.push({
      tool,
      ...(typeof server === "string" ? { server } : {}),
      ...(parsedArgs ? { arguments: parsedArgs } : {}),
      ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      ...(typeof cwd === "string" ? { cwd } : {}),
      ...(inputMapping ? { inputMapping } : {}),
      ...(onMappingMissing ? { onMappingMissing } : {}),
    });
  }

  return { steps, ...(autoWrappedSteps > 0 ? { autoWrappedSteps } : {}) };
}

function validateCacheClearArgs(
  args: unknown
): { tool?: string; server?: string } | CallToolResult {
  if (args === undefined) return {};
  if (!isRecord(args)) {
    return errorResult("invalid_arguments", "cache clear arguments must be an object", {
      field: "arguments",
    });
  }

  const tool = args.tool === undefined ? undefined : validateToolName(args.tool, "tool");
  if (tool !== undefined && typeof tool !== "string") return tool;

  const server =
    args.server === undefined ? undefined : validateToolName(args.server, "server");
  if (server !== undefined && typeof server !== "string") return server;

  return {
    ...(typeof tool === "string" ? { tool } : {}),
    ...(typeof server === "string" ? { server } : {}),
  };
}

type DryRunMode = "call" | "parallel" | "batch" | "pipeline";

type RecipeArgs = { recipe: string; arguments?: Record<string, unknown> };

type ExpandedRecipeInvocation = {
  recipeName: string;
  recipe: RecipeConfig;
  args: Record<string, unknown>;
};

interface DryRunCall {
  tool: string;
  server?: string;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  cwd?: string;
  source:
    | { mode: "call" }
    | { mode: "parallel"; index: number }
    | { mode: "batch"; index: number }
    | {
      mode: "pipeline";
      step: number;
      hasInputMapping: boolean;
      onMappingMissing: "continue" | "fail";
    };
}

function validateDryRunArgs(
  args: unknown,
  inputProperties: InputPropertyLookup
): { mode: DryRunMode; calls: DryRunCall[] } | CallToolResult {
  if (!isRecord(args)) {
    return errorResult("invalid_arguments", "dry run arguments must be an object", {
      field: "arguments",
    });
  }

  const modeRaw = args.mode;
  const mode = modeRaw === undefined
    ? undefined
    : validateToolName(modeRaw, "mode");
  if (mode !== undefined && typeof mode !== "string") return mode;

  const normalizedMode = mode as DryRunMode | undefined;
  if (
    normalizedMode !== undefined &&
    normalizedMode !== "call" &&
    normalizedMode !== "parallel" &&
    normalizedMode !== "batch" &&
    normalizedMode !== "pipeline"
  ) {
    return errorResult(
      "invalid_arguments",
      '"mode" must be one of "call", "parallel", "batch", or "pipeline"',
      { field: "mode" }
    );
  }

  const inferredMode: DryRunMode | undefined = normalizedMode
    ?? (Array.isArray(args.calls)
      ? "parallel"
      : Array.isArray(args.items)
        ? "batch"
        : Array.isArray(args.steps)
          ? "pipeline"
          : typeof args.tool === "string"
            ? "call"
            : undefined);

  if (!inferredMode) {
    return errorResult(
      "invalid_arguments",
      'unable to infer dry run mode; provide "mode" or one of: calls/items/steps/tool',
      { field: "mode" }
    );
  }

  if (inferredMode === "call") {
    const tool = validateToolName(args.tool, "tool");
    if (typeof tool !== "string") return tool;
    const server =
      args.server === undefined ? undefined : validateToolName(args.server, "server");
    if (server !== undefined && typeof server !== "string") return server;
    const parsedArgs = validateArgumentsObject(args.arguments, "arguments");
    if (parsedArgs !== undefined && !isRecord(parsedArgs)) return parsedArgs;
    const timeoutMs = validateTimeoutMs(args.timeoutMs, "timeoutMs");
    if (timeoutMs !== undefined && typeof timeoutMs !== "number") return timeoutMs;
    const cwd = validateCwd(args.cwd, "cwd");
    if (cwd !== undefined && typeof cwd !== "string") return cwd;
    return {
      mode: "call",
      calls: [{
        tool,
        ...(typeof server === "string" ? { server } : {}),
        ...(parsedArgs ? { arguments: parsedArgs } : {}),
        ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        ...(typeof cwd === "string" ? { cwd } : {}),
        source: { mode: "call" },
      }],
    };
  }

  if (inferredMode === "parallel") {
    const validated = validateParallelArgs(args, inputProperties);
    if (isToolErrorResult(validated)) return validated;
    return {
      mode: "parallel",
      calls: validated.calls.map((call, index) => ({
        ...call,
        source: { mode: "parallel", index },
      })),
    };
  }

  if (inferredMode === "batch") {
    const validated = validateBatchArgs(args, inputProperties);
    if (isToolErrorResult(validated)) return validated;
    return {
      mode: "batch",
      calls: validated.items.map((item, index) => ({
        tool: validated.tool,
        ...(validated.server ? { server: validated.server } : {}),
        arguments: item.arguments,
        ...((item.timeoutMs ?? validated.timeoutMs) !== undefined
          ? { timeoutMs: item.timeoutMs ?? validated.timeoutMs }
          : {}),
        ...((item.cwd ?? validated.cwd) !== undefined
          ? { cwd: item.cwd ?? validated.cwd }
          : {}),
        source: { mode: "batch", index },
      })),
    };
  }

  const validated = validatePipelineArgs(args, inputProperties);
  if (isToolErrorResult(validated)) return validated;
  return {
    mode: "pipeline",
    calls: validated.steps.map((step, stepIndex) => ({
      tool: step.tool,
      ...(step.server ? { server: step.server } : {}),
      ...(step.arguments ? { arguments: step.arguments } : {}),
      ...(step.timeoutMs ? { timeoutMs: step.timeoutMs } : {}),
      ...(step.cwd ? { cwd: step.cwd } : {}),
      source: {
        mode: "pipeline",
        step: stepIndex,
        hasInputMapping: !!step.inputMapping,
        onMappingMissing: step.onMappingMissing ?? "continue",
      },
    })),
  };
}

function extractStructuredError(result: CallToolResult): {
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  const structured = isRecord(result.structuredContent)
    ? result.structuredContent
    : undefined;
  const maybe = isRecord(structured?.error) ? structured.error : undefined;
  if (maybe && typeof maybe.message === "string") {
    return {
      code: typeof maybe.code === "string" ? maybe.code : "unknown_error",
      message: maybe.message,
      ...(isRecord(maybe.details) ? { details: maybe.details } : {}),
    };
  }
  return {
    code: "unknown_error",
    message: extractText(result) || "unknown error",
  };
}

function validateRecipeArgs(args: unknown): RecipeArgs | CallToolResult {
  if (!isRecord(args)) {
    return errorResult("invalid_arguments", '"recipe" must be a non-empty string', {
      field: "recipe",
    });
  }

  const recipe = validateToolName(args.recipe, "recipe");
  if (typeof recipe !== "string") return recipe;

  const parsedArgs = validateArgumentsObject(args.arguments, "arguments");
  if (parsedArgs !== undefined && !isRecord(parsedArgs)) return parsedArgs;

  return {
    recipe,
    ...(parsedArgs ? { arguments: parsedArgs } : {}),
  };
}

function substituteRecipeValue(
  value: unknown,
  provided: Record<string, unknown>,
  path: string
): unknown | CallToolResult {
  if (Array.isArray(value)) {
    const replaced: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      const nested = substituteRecipeValue(value[index], provided, `${path}[${index}]`);
      if (isToolErrorResult(nested)) return nested;
      replaced.push(nested);
    }
    return replaced;
  }

  if (!isRecord(value)) return value;

  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0][0] === "$param") {
    const name = entries[0][1];
    if (typeof name !== "string" || name.trim().length === 0) {
      return errorResult(
        "invalid_arguments",
        `${path}.$param must be a non-empty string`,
        { field: `${path}.$param` }
      );
    }
    if (!Object.prototype.hasOwnProperty.call(provided, name)) {
      return errorResult(
        "invalid_arguments",
        `recipe argument "${name}" is required`,
        { field: `arguments.${name}`, parameter: name }
      );
    }
    return provided[name];
  }

  const replaced: Record<string, unknown> = {};
  for (const [key, nestedValue] of entries) {
    const nested = substituteRecipeValue(
      nestedValue,
      provided,
      path ? `${path}.${key}` : key
    );
    if (isToolErrorResult(nested)) return nested;
    replaced[key] = nested;
  }
  return replaced;
}

export function expandRecipeInvocation(
  recipes: Record<string, RecipeConfig> | undefined,
  args: unknown
): ExpandedRecipeInvocation | CallToolResult {
  const parsed = validateRecipeArgs(args);
  if (isToolErrorResult(parsed)) return parsed;

  const recipe = recipes?.[parsed.recipe];
  if (!recipe) {
    return errorResult("recipe_not_found", `recipe "${parsed.recipe}" not found`, {
      recipe: parsed.recipe,
      availableRecipes: Object.keys(recipes ?? {}).sort(),
    });
  }

  const substituted = substituteRecipeValue(
    recipe,
    parsed.arguments ?? {},
    `recipes.${parsed.recipe}`
  );
  if (isToolErrorResult(substituted)) return substituted;

  const expandedRecipe = substituted as RecipeConfig;
  const expandedArgs: Record<string, unknown> = { mode: expandedRecipe.mode };
  if (expandedRecipe.server !== undefined) expandedArgs.server = expandedRecipe.server;
  if (expandedRecipe.tool !== undefined) expandedArgs.tool = expandedRecipe.tool;
  if (expandedRecipe.arguments !== undefined) expandedArgs.arguments = expandedRecipe.arguments;
  if (expandedRecipe.timeoutMs !== undefined) expandedArgs.timeoutMs = expandedRecipe.timeoutMs;
  if (expandedRecipe.cwd !== undefined) expandedArgs.cwd = expandedRecipe.cwd;
  if (expandedRecipe.calls !== undefined) expandedArgs.calls = expandedRecipe.calls;
  if (expandedRecipe.items !== undefined) expandedArgs.items = expandedRecipe.items;
  if (expandedRecipe.steps !== undefined) expandedArgs.steps = expandedRecipe.steps;

  return {
    recipeName: parsed.recipe,
    recipe,
    args: expandedArgs,
  };
}

export async function handleParallel(
  upstream: UpstreamManager,
  cache: CallCache,
  args: unknown,
  maxConcurrency: number,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat,
  briefSink?: BriefSink
): Promise<CallToolResult> {
  const concurrencyError = validateConcurrency(maxConcurrency);
  if (concurrencyError) return concurrencyError;
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  const brief = resolveBriefSink(args, briefSink);
  if (isToolErrorResult(brief)) return brief;

  const parsedArgs = validateParallelArgs(args, inputPropertyLookup(upstream));
  if (isToolErrorResult(parsedArgs)) return parsedArgs;

  const startTime = Date.now();
  const { calls, autoWrappedCalls } = parsedArgs;
  const promises = calls.map(async (call) => {
    const callStart = Date.now();
    try {
      const callContext = contextWithCallOverrides(context, {
        timeoutMs: call.timeoutMs,
        cwd: call.cwd,
      });
      const prepared = await prepareResolvedCacheKey(
        upstream,
        call.tool,
        call.arguments,
        call.server,
        callContext
      );
      if (isToolErrorResult(prepared)) {
        return { call, result: unwrapResult(prepared), durationMs: Date.now() - callStart };
      }
      const cacheScope = cacheScopeForCall(upstream, call.tool, prepared.server, callContext);
      const annotations = prepared.preparedCall?.annotations;
      const { result } = await cache.getOrLoad(
        {
          tool: call.tool,
          args: prepared.args,
          server: prepared.server,
          scope: cacheScope,
          annotations,
          signal: callContext?.signal,
        },
        (operationSignal) => invokeResolved(
          upstream,
          call.tool,
          prepared,
          contextWithSafeRetry(
            cache,
            call.tool,
            prepared.server,
            contextWithSignal(callContext, operationSignal),
            annotations
          )
        )
      );
      return { call, result: unwrapResult(result), durationMs: Date.now() - callStart };
    } catch (err) {
      return {
        call,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - callStart,
      };
    }
  });

  const results = await Promise.all(promises);
  const failedIndexes = results.flatMap((result, index) => {
    if (result.error || (isRecord(result.result) && result.result.isError === true)) {
      return [index];
    }
    return [];
  });
  const failed = failedIndexes.length;
  const output: FanOutPayload = {
    status: failed === 0 ? "completed" : "partial",
    results,
    totalDurationMs: Date.now() - startTime,
    succeeded: results.length - failed,
    failed,
    failedIndexes,
    ...(autoWrappedCalls
      ? {
          warnings: [
            {
              code: "auto_wrapped_flat_calls",
              message: `Auto-wrapped ${autoWrappedCalls} flat call${autoWrappedCalls === 1 ? "" : "s"} into the {arguments} shape.`,
              recommendation:
                "Canonical shape is calls: [{ tool, arguments: {...} }]. Reserved keys (server, cwd, timeoutMs) stay outside arguments; cwd/timeoutMs are also forwarded when the tool declares them.",
            },
          ],
        }
      : {}),
  };

  return brief
    ? briefFanOutResult("parallel", output, outputFormat, brief)
    : successResult(output, outputFormat);
}

export async function handleBatch(
  upstream: UpstreamManager,
  cache: CallCache,
  args: unknown,
  maxConcurrency: number,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat,
  briefSink?: BriefSink
): Promise<CallToolResult> {
  const concurrencyError = validateConcurrency(maxConcurrency);
  if (concurrencyError) return concurrencyError;
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  const brief = resolveBriefSink(args, briefSink);
  if (isToolErrorResult(brief)) return brief;

  const parsedArgs = validateBatchArgs(args, inputPropertyLookup(upstream));
  if (isToolErrorResult(parsedArgs)) return parsedArgs;

  const startTime = Date.now();
  const { server, tool, items, timeoutMs, cwd, autoWrappedItems } = parsedArgs;

  let succeeded = 0;
  let failed = 0;

  const promises = items.map(async (item, index) => {
    const callStart = Date.now();
    try {
      const callContext = contextWithCallOverrides(context, {
        timeoutMs: item.timeoutMs ?? timeoutMs,
        cwd: item.cwd ?? cwd,
      });
      const prepared = await prepareResolvedCacheKey(
        upstream,
        tool,
        item.arguments,
        server,
        callContext
      );
      if (isToolErrorResult(prepared)) {
        failed++;
        return { index, result: unwrapResult(prepared), durationMs: Date.now() - callStart };
      }
      const cacheScope = cacheScopeForCall(upstream, tool, prepared.server, callContext);
      const annotations = prepared.preparedCall?.annotations;
      const { result } = await cache.getOrLoad(
        {
          tool,
          args: prepared.args,
          server: prepared.server,
          scope: cacheScope,
          annotations,
          signal: callContext?.signal,
        },
        (operationSignal) => invokeResolved(
          upstream,
          tool,
          prepared,
          contextWithSafeRetry(
            cache,
            tool,
            prepared.server,
            contextWithSignal(callContext, operationSignal),
            annotations
          )
        )
      );
      if (result.isError) failed++;
      else succeeded++;
      return { index, result: unwrapResult(result), durationMs: Date.now() - callStart };
    } catch (err) {
      failed++;
      return {
        index,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - callStart,
      };
    }
  });

  const results = await Promise.all(promises);
  const failedIndexes = results.flatMap((result) => {
    if (result.error || (isRecord(result.result) && result.result.isError === true)) {
      return [result.index];
    }
    return [];
  });
  const output: FanOutPayload = {
    status: failed === 0 ? "completed" : "partial",
    results,
    totalDurationMs: Date.now() - startTime,
    succeeded,
    failed,
    failedIndexes,
    ...(autoWrappedItems
      ? {
          warnings: [
            {
              code: "auto_wrapped_flat_items",
              message: `Auto-wrapped ${autoWrappedItems} flat item${autoWrappedItems === 1 ? "" : "s"} into the {arguments} shape.`,
              recommendation:
                "Canonical shape is items: [{ arguments: {...} }]. Reserved per-item keys (cwd, timeoutMs) stay outside arguments; they are also forwarded when the tool declares them.",
            },
          ],
        }
      : {}),
  };

  return brief
    ? briefFanOutResult("batch", output, outputFormat, brief)
    : successResult(output, outputFormat);
}

export async function handlePipeline(
  upstream: UpstreamManager,
  cache: CallCache,
  args: unknown,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat
): Promise<CallToolResult> {
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  const parsedArgs = validatePipelineArgs(args, inputPropertyLookup(upstream));
  if (isToolErrorResult(parsedArgs)) return parsedArgs;

  const startTime = Date.now();
  const { steps, autoWrappedSteps } = parsedArgs;
  const stepResults: Array<{
    step: number;
    tool: string;
    mappedArguments?: Record<string, unknown>;
    skippedMappings?: Array<{ argument: string; expression: string; reason: string }>;
    result?: unknown;
    error?: string;
    durationMs: number;
  }> = [];
  let previousText = "";

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const callStart = Date.now();

    const mergedArgs: Record<string, unknown> = { ...(step.arguments ?? {}) };
    const mappedArguments: Record<string, unknown> = {};
    const skippedMappings: Array<{ argument: string; expression: string; reason: string }> = [];

    // Keys whose values come from the previous step's (untrusted) output. Their
    // values must NOT be interpreted as $file/$jsonFile references during
    // argument resolution — otherwise attacker-shaped output could make callmux
    // read a local file and forward it downstream. See resolveToolArguments.
    const opaqueArgumentKeys = new Set<string>();
    if (step.inputMapping && i > 0) {
      for (const [argName, expr] of Object.entries(step.inputMapping)) {
        const resolved = resolveMappingWithDiagnostics(previousText, expr);
        if (resolved.matched) {
          mergedArgs[argName] = resolved.value;
          mappedArguments[argName] = resolved.value;
          opaqueArgumentKeys.add(argName);
        } else {
          skippedMappings.push({
            argument: argName,
            expression: expr,
            reason: resolved.reason,
          });
        }
      }
    }

    if (skippedMappings.length > 0 && step.onMappingMissing === "fail") {
      stepResults.push({
        step: i,
        tool: step.tool,
        ...(Object.keys(mappedArguments).length > 0 ? { mappedArguments } : {}),
        skippedMappings,
        error: "required inputMapping failed",
        durationMs: Date.now() - callStart,
      });

      return successResult({
        status: "failed",
        failedStep: i,
        steps: stepResults,
        totalDurationMs: Date.now() - startTime,
      }, outputFormat);
    }

    try {
      const callContext = contextWithCallOverrides(context, {
        timeoutMs: step.timeoutMs,
        cwd: step.cwd,
      });
      const prepared = await prepareResolvedCacheKey(
        upstream,
        step.tool,
        mergedArgs,
        step.server,
        callContext,
        opaqueArgumentKeys
      );
      if (isToolErrorResult(prepared)) {
        stepResults.push({
          step: i,
          tool: step.tool,
          ...(Object.keys(mappedArguments).length > 0 ? { mappedArguments } : {}),
          ...(skippedMappings.length > 0 ? { skippedMappings } : {}),
          result: unwrapResult(prepared),
          durationMs: Date.now() - callStart,
        });

        return successResult({
          status: "failed",
          failedStep: i,
          steps: stepResults,
          totalDurationMs: Date.now() - startTime,
        }, outputFormat);
      }
      const cacheScope = cacheScopeForCall(upstream, step.tool, prepared.server, callContext);
      const annotations = prepared.preparedCall?.annotations;
      const { result } = await cache.getOrLoad(
        {
          tool: step.tool,
          args: prepared.args,
          server: prepared.server,
          scope: cacheScope,
          annotations,
          signal: callContext?.signal,
        },
        (operationSignal) => invokeResolved(
          upstream,
          step.tool,
          prepared,
          contextWithSafeRetry(
            cache,
            step.tool,
            prepared.server,
            contextWithSignal(callContext, operationSignal),
            annotations
          )
        )
      );

      const durationMs = Date.now() - callStart;
      stepResults.push({
        step: i,
        tool: step.tool,
        ...(Object.keys(mappedArguments).length > 0 ? { mappedArguments } : {}),
        ...(skippedMappings.length > 0 ? { skippedMappings } : {}),
        result: unwrapResult(result),
        durationMs,
      });

      if (result.isError) {
        return successResult({
          status: "failed",
          failedStep: i,
          steps: stepResults,
          totalDurationMs: Date.now() - startTime,
        }, outputFormat);
      }

      previousText = extractText(result);
    } catch (err) {
      stepResults.push({
        step: i,
        tool: step.tool,
        ...(Object.keys(mappedArguments).length > 0 ? { mappedArguments } : {}),
        ...(skippedMappings.length > 0 ? { skippedMappings } : {}),
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - callStart,
      });

      return successResult({
        status: "failed",
        failedStep: i,
        steps: stepResults,
        totalDurationMs: Date.now() - startTime,
      }, outputFormat);
    }
  }

  return successResult({
    status: "completed",
    steps: stepResults,
    finalResult: stepResults[stepResults.length - 1]?.result,
    totalDurationMs: Date.now() - startTime,
    ...(autoWrappedSteps
      ? {
          warnings: [
            {
              code: "auto_wrapped_flat_steps",
              message: `Auto-wrapped ${autoWrappedSteps} flat step${autoWrappedSteps === 1 ? "" : "s"} into the {arguments} shape.`,
              recommendation:
                "Canonical shape is steps: [{ tool, arguments: {...} }]. Reserved keys (server, cwd, timeoutMs, inputMapping, onMappingMissing) stay outside arguments.",
            },
          ],
        }
      : {}),
  }, outputFormat);
}

export async function handleDryRun(
  upstream: UpstreamManager,
  cache: CallCache,
  args: unknown,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat
): Promise<CallToolResult> {
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  const parsed = validateDryRunArgs(args, inputPropertyLookup(upstream));
  if (isToolErrorResult(parsed)) return parsed;

  const items: Array<Record<string, unknown>> = [];
  let estimatedResolvedArgumentBytes = 0;
  let cacheHitCandidates = 0;
  let invalidCalls = 0;
  let warningCount = 0;

  for (const call of parsed.calls) {
    const callContext = contextWithCallOverrides(context, {
      timeoutMs: call.timeoutMs,
      cwd: call.cwd,
    });
    const prepare = await upstream.prepareToolCall(
      call.tool,
      call.arguments,
      call.server,
      { modelClientCoercion: true, context: callContext }
    );

    if ("error" in prepare) {
      invalidCalls++;
      items.push({
        source: call.source,
        tool: call.tool,
        ...(call.server ? { server: call.server } : {}),
        error: extractStructuredError(prepare.error),
      });
      continue;
    }

    const cacheScope = cacheScopeForCall(upstream, call.tool, prepare.server, callContext);
    const cacheHit = cache.get(
      call.tool,
      prepare.resolvedArguments,
      prepare.server,
      cacheScope,
      prepare.annotations
    ) !== null;
    if (cacheHit) cacheHitCandidates++;

    const resolvedArguments = prepare.resolvedArguments;
    const resolvedArgumentBytes = resolvedArguments
      ? Buffer.byteLength(JSON.stringify(resolvedArguments), "utf8")
      : 0;
    estimatedResolvedArgumentBytes += resolvedArgumentBytes;
    const warnings = resolvedArguments
      ? collectArgumentWarnings(resolvedArguments)
      : [];
    for (const path of prepare.clientCoercions ?? []) {
      warnings.push({
        code: "client_stringifies_structured_value",
        canonicalCode: "structured_value_coerced_to_string_on_wire",
        path,
        message:
          "The MCP client JSON-stringifies this object/array before callmux receives it because the target field is typed as a string. Dry run models that wire coercion so it matches the real call.",
        recommendation:
          'A lone {"$file":"…"} object still resolves to file content; any other structured value is forwarded as literal JSON text, not a parsed object.',
      });
    }
    if (call.source.mode === "pipeline" && call.source.hasInputMapping) {
      warnings.push({
        code: "pipeline_mapping_not_evaluated_in_dry_run",
        path: `steps[${call.source.step}].inputMapping`,
        message:
          "Pipeline inputMapping depends on the previous step output and is not evaluated in dry run.",
        recommendation:
          call.source.onMappingMissing === "fail"
            ? 'Live execution will stop before this step if a mapping is missing.'
            : 'Use onMappingMissing: "fail" when missing mapped values must stop before side effects.',
      });
    }
    warningCount += warnings.length;

    items.push({
      source: call.source,
      tool: call.tool,
      ...(call.server ? { serverHint: call.server } : {}),
      ...(call.timeoutMs ? { timeoutMs: call.timeoutMs } : {}),
      ...(call.cwd ? { cwd: call.cwd } : {}),
      resolved: {
        server: prepare.server,
        actualTool: prepare.actualName,
        qualifiedTool: `${prepare.server}__${prepare.actualName}`,
      },
      ...(resolvedArguments ? { resolvedArguments } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      resolvedArgumentBytes,
      cacheHitCandidate: cacheHit,
      ...(call.source.mode === "pipeline" && call.source.hasInputMapping
        ? { note: "inputMapping not applied in dry run (depends on previous step output)" }
        : {}),
    });
  }

  const totalCalls = parsed.calls.length;
  const validCalls = totalCalls - invalidCalls;
  return successResult({
    mode: parsed.mode,
    valid: invalidCalls === 0,
    items,
    summary: {
      totalCalls,
      validCalls,
      invalidCalls,
      cacheHitCandidates,
      estimatedResolvedArgumentBytes,
      warningCount,
    },
  }, outputFormat);
}

export async function handleCall(
  upstream: UpstreamManager,
  cache: CallCache,
  args: unknown,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat,
  toolPrefix?: string
): Promise<CallToolResult> {
  if (!isRecord(args)) {
    return errorResult("invalid_arguments", '"tool" must be a non-empty string', {
      field: "tool",
    });
  }
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;

  const tool = validateToolName(args.tool, "tool");
  if (typeof tool !== "string") return tool;

  const server =
    args.server === undefined ? undefined : validateToolName(args.server, "server");
  if (server !== undefined && typeof server !== "string") return server;

  // Auto-wrap a flat call ({tool, foo, bar}) into {tool, arguments: {foo, bar}}.
  // Reserved meta keys (server, timeoutMs, cwd, forceReconnect, outputFormat)
  // stay at the top level; everything else lifts into arguments.
  const liftedArgs = liftFlatArguments(
    args,
    CALL_RESERVED_KEYS,
    false,
    "call",
    inputPropertyLookup(upstream)(tool, server)
  );
  if (isToolErrorResult(liftedArgs)) return liftedArgs;
  const parsedArgs = validateArgumentsObject(liftedArgs.source, "arguments");
  if (parsedArgs !== undefined && !isRecord(parsedArgs)) return parsedArgs;
  const timeoutMs = validateTimeoutMs(args.timeoutMs, "timeoutMs");
  if (timeoutMs !== undefined && typeof timeoutMs !== "number") return timeoutMs;
  const cwd = validateCwd(args.cwd, "cwd");
  if (cwd !== undefined && typeof cwd !== "string") return cwd;
  const forceReconnect = args.forceReconnect === undefined
    ? false
    : typeof args.forceReconnect === "boolean"
      ? args.forceReconnect
      : undefined;
  if (forceReconnect === undefined) {
    return errorResult("invalid_arguments", '"forceReconnect" must be a boolean', {
      field: "forceReconnect",
    });
  }

  const resolved = upstream.resolveServer(tool, server);
  if (!resolved) {
    const available = server
      ? upstream.getServerTools(server)
      : upstream.getServerNames().flatMap((s) => upstream.getServerTools(s));
    const previewLimit = 25;
    return errorResult("tool_not_found", `tool "${tool}" not found`, {
      tool,
      totalAvailable: available.length,
      available: available.slice(0, previewLimit),
      ...(available.length > previewLimit
        ? {
            hint: `Showing ${previewLimit} of ${available.length} tools. Use ${metaToolName("search_tools", toolPrefix)} to find the right one.`,
          }
        : {}),
    });
  }
  if ("error" in resolved) return resolved.error;

  const callContext = contextWithCallOverrides(context, {
    ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
  });
  const prepared = await prepareResolvedCacheKey(
    upstream,
    tool,
    parsedArgs,
    server,
    callContext
  );
  if (isToolErrorResult(prepared)) return prepared;
  const cacheScope = cacheScopeForCall(upstream, tool, prepared.server, callContext);
  const annotations = prepared.preparedCall?.annotations;
  const { result } = await cache.getOrLoad(
    {
      tool,
      args: prepared.args,
      server: prepared.server,
      scope: cacheScope,
      annotations,
      signal: callContext?.signal,
    },
    (operationSignal) => invokeResolved(upstream, tool, prepared, {
      ...contextWithSafeRetry(
        cache,
        tool,
        prepared.server,
        contextWithSignal(callContext, operationSignal),
        annotations
      ),
      forceReconnect,
    })
  );
  return formatResultIfStructured(result, outputFormat);
}

interface SearchableTool {
  qualifiedName: string;
  name: string;
  server: string;
  description?: string;
  inputFields: string[];
  inputSchema?: Tool["inputSchema"];
}

function normalizeSearchText(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_./:-]+/g, " ")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .toLowerCase()
    .trim();
}

function searchTokens(value: string): string[] {
  const normalized = normalizeSearchText(value);
  return normalized ? normalized.split(/\s+/).filter(Boolean) : [];
}

function searchInputSchema(schema: unknown): Record<string, unknown> {
  while (isRecord(schema)) {
    if (isRecord(schema.properties) || !isRecord(schema.inputSchema)) return schema;
    schema = schema.inputSchema;
  }
  return {};
}

function searchSignature(tool: SearchableTool): string {
  const schema = searchInputSchema(tool.inputSchema);
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const parameters = tool.inputFields.map((field) => {
    const property = properties[field];
    const type = isRecord(property) ? property.type : undefined;
    const hint = typeof type === "string" ? type
      : Array.isArray(type) && type.length && type.every((item) => typeof item === "string")
        ? type.join("|")
        : "unknown";
    const name = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(field) ? field : JSON.stringify(field);
    return `${name}${required.has(field) ? "" : "?"}: ${hint}`;
  });
  return `${tool.qualifiedName}(${parameters.join(", ")})`;
}

function getSearchableTools(upstream: UpstreamManager): SearchableTool[] {
  const withCatalog = upstream as UpstreamManager & {
    getTools?: () => Array<{ qualifiedName: string; server: string; tool: Tool }>;
  };

  if (typeof withCatalog.getTools === "function") {
    return withCatalog.getTools()
      .map(({ qualifiedName, server, tool }) => {
        const { properties } = searchInputSchema(tool.inputSchema);
        return {
          qualifiedName,
          name: tool.name,
          server,
          ...(tool.description ? { description: tool.description } : {}),
          inputFields: isRecord(properties) ? Object.keys(properties).sort() : [],
          inputSchema: tool.inputSchema,
        };
      })
      .sort((a, b) =>
        a.server.localeCompare(b.server) || a.name.localeCompare(b.name)
      );
  }

  return upstream.getServerNames().flatMap((server) =>
    upstream.getToolsWithDescriptions(server).map((tool) => ({
      qualifiedName: `${server}__${tool.name}`,
      name: tool.name,
      server,
      ...(tool.description ? { description: tool.description } : {}),
      inputFields: [],
    }))
  );
}

function scoreToolSearchResult(tool: SearchableTool, query: string): number {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return 0;

  const name = normalizeSearchText(tool.name);
  const qualifiedName = normalizeSearchText(tool.qualifiedName);
  const server = normalizeSearchText(tool.server);
  const description = normalizeSearchText(tool.description ?? "");
  const inputFields = normalizeSearchText(tool.inputFields.join(" "));
  const inputFieldSet = new Set(inputFields ? inputFields.split(/\s+/) : []);
  const haystack = `${qualifiedName} ${name} ${server} ${description} ${inputFields}`;

  let score = 0;
  for (const token of tokens) {
    if (name === token) score += 12;
    if (name.startsWith(token)) score += 8;
    if (name.includes(token)) score += 6;
    if (qualifiedName.includes(token)) score += 5;
    if (inputFieldSet.has(token)) score += 4;
    if (server === token || server.includes(token)) score += 3;
    if (description.includes(token)) score += 2;
    if (haystack.includes(token)) score += 1;
  }

  const queryNormalized = normalizeSearchText(query);
  if (name.includes(queryNormalized)) score += 10;
  if (qualifiedName.includes(queryNormalized)) score += 6;
  if (description.includes(queryNormalized)) score += 3;

  return score;
}

export function handleDescribeTool(
  upstream: UpstreamManager,
  args: unknown,
  defaultOutputFormat?: OutputFormat
): CallToolResult {
  const parsed = isRecord(args) ? args : {};
  const outputFormat = resolveOutputFormat(parsed, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  const tool = validateToolName(parsed.tool, "tool");
  if (typeof tool !== "string") return tool;
  const server =
    parsed.server === undefined ? undefined : validateToolName(parsed.server, "server");
  if (server !== undefined && typeof server !== "string") return server;

  const definition = upstream.getToolDefinition(tool, server);
  if (!definition) {
    const resolved = upstream.resolveServer(tool, server);
    if (resolved && "error" in resolved) return resolved.error;
    return errorResult("tool_not_found", `tool "${tool}" not found`, { tool });
  }
  return jsonResult({ ...definition }, { outputFormat });
}

export function handleSearchTools(
  upstream: UpstreamManager,
  defaultDescriptionMaxLength: number | undefined,
  args: unknown,
  defaultOutputFormat?: OutputFormat
): CallToolResult {
  if (args !== undefined && !isRecord(args)) {
    return errorResult("invalid_arguments", "arguments must be an object", {
      field: "arguments",
    });
  }

  const parsed = isRecord(args) ? args : {};
  const outputFormat = resolveOutputFormat(parsed, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  if (parsed.query !== undefined && typeof parsed.query !== "string") {
    return errorResult("invalid_arguments", "query must be a string", {
      field: "query",
    });
  }

  const server =
    parsed.server === undefined ? undefined : validateToolName(parsed.server, "server");
  if (server !== undefined && typeof server !== "string") return server;

  const limit = validatePositiveInteger(parsed.limit, "limit", 50);
  if (limit !== undefined && typeof limit !== "number") return limit;

  let descriptionMaxLength =
    defaultDescriptionMaxLength && defaultDescriptionMaxLength > 0
      ? defaultDescriptionMaxLength
      : undefined;
  if (parsed.descriptionMaxLength !== undefined) {
    if (
      typeof parsed.descriptionMaxLength !== "number" ||
      !Number.isInteger(parsed.descriptionMaxLength) ||
      parsed.descriptionMaxLength < 0
    ) {
      return errorResult(
        "invalid_arguments",
        "descriptionMaxLength must be a non-negative integer",
        { field: "descriptionMaxLength" }
      );
    }
    descriptionMaxLength =
      parsed.descriptionMaxLength > 0 ? parsed.descriptionMaxLength : undefined;
  }

  if (parsed.includeSchema !== undefined && typeof parsed.includeSchema !== "boolean") {
    return errorResult("invalid_arguments", "includeSchema must be a boolean", {
      field: "includeSchema",
    });
  }
  const includeSchema = parsed.includeSchema === true;

  const query = typeof parsed.query === "string" ? parsed.query : "";
  const allTools = getSearchableTools(upstream);
  const serverTools = server
    ? allTools.filter((tool) => tool.server === server)
    : allTools;

  if (server && !upstream.getServerNames().includes(server)) {
    return errorResult("server_not_found", `server "${server}" not found`, {
      server,
      availableServers: upstream.getServerNames(),
    });
  }

  const queryTokenCount = searchTokens(query).length;
  const matches = serverTools
    .map((tool) => ({ tool, score: scoreToolSearchResult(tool, query) }))
    .filter((entry) => queryTokenCount === 0 || entry.score > 0)
    .sort((a, b) =>
      b.score - a.score ||
      a.tool.server.localeCompare(b.tool.server) ||
      a.tool.name.localeCompare(b.tool.name)
    );

  const resultLimit = limit ?? 10;
  const truncate = (description: string | undefined): string | undefined => {
    if (!description) return description;
    if (!descriptionMaxLength || description.length <= descriptionMaxLength) {
      return description;
    }
    return description.slice(0, descriptionMaxLength) + "...";
  };

  return jsonResult({
    query,
    ...(server ? { server } : {}),
    totalTools: serverTools.length,
    found: matches.length,
    limit: resultLimit,
    results: matches.slice(0, resultLimit).map(({ tool, score }) => ({
      tool: tool.qualifiedName,
      name: tool.name,
      server: tool.server,
      score,
      ...(tool.description !== undefined
        ? { description: truncate(tool.description) }
        : {}),
      ...(tool.inputFields.length > 0 ? { inputFields: tool.inputFields } : {}),
      ...(tool.inputSchema ? {
        schemaVersion: createHash("sha256")
          .update(JSON.stringify(stableValue(tool.inputSchema)))
          .digest("hex"),
      } : {}),
      ...(!includeSchema ? { signature: searchSignature(tool) } : {}),
      ...(includeSchema && tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    })),
  }, { outputFormat });
}

export function handleGetResult(
  responseStore: ResponseStore,
  args: unknown,
  defaultOutputFormat?: OutputFormat,
  owner?: string
): CallToolResult {
  return responseStore.query(args, defaultOutputFormat, owner);
}

export async function handleRecipeRun(
  upstream: UpstreamManager,
  cache: CallCache,
  recipes: Record<string, RecipeConfig> | undefined,
  args: unknown,
  maxConcurrency: number,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat,
  toolPrefix?: string
): Promise<CallToolResult> {
  const expanded = expandRecipeInvocation(recipes, args);
  if (isToolErrorResult(expanded)) return expanded;
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;

  switch (expanded.recipe.mode) {
    case "call": {
      // `mode` only selects the dry-run shape; it is not a call argument.
      const { mode: _mode, ...callArgs } = expanded.args;
      return handleCall(upstream, cache, callArgs, context, outputFormat, toolPrefix);
    }
    case "parallel":
      return handleParallel(
        upstream,
        cache,
        expanded.args,
        maxConcurrency,
        context,
        outputFormat
      );
    case "batch":
      return handleBatch(
        upstream,
        cache,
        expanded.args,
        maxConcurrency,
        context,
        outputFormat
      );
    case "pipeline":
      return handlePipeline(upstream, cache, expanded.args, context, outputFormat);
  }
}

export async function handleRecipeDryRun(
  upstream: UpstreamManager,
  cache: CallCache,
  recipes: Record<string, RecipeConfig> | undefined,
  args: unknown,
  context?: ToolCallContext,
  defaultOutputFormat?: OutputFormat
): Promise<CallToolResult> {
  const expanded = expandRecipeInvocation(recipes, args);
  if (isToolErrorResult(expanded)) return expanded;
  const outputFormat = resolveOutputFormat(args, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;

  const result = await handleDryRun(
    upstream,
    cache,
    expanded.args,
    context,
    outputFormat
  );
  if (result.isError || !isRecord(result.structuredContent)) return result;

  return jsonResult({
    recipe: expanded.recipeName,
    ...result.structuredContent,
  }, { outputFormat });
}

export function handleCacheClear(
  cache: CallCache,
  args: unknown
): CallToolResult {
  const parsedArgs = validateCacheClearArgs(args);
  if (isToolErrorResult(parsedArgs)) return parsedArgs;

  const before = cache.size;
  cache.invalidate(parsedArgs.tool, parsedArgs.server);
  const cleared = before - cache.size;

  if (parsedArgs.tool && parsedArgs.server) {
    return jsonResult({
      cleared,
      tool: parsedArgs.tool,
      server: parsedArgs.server,
      scope: "tool-server",
    });
  }

  if (parsedArgs.tool) {
    return jsonResult({
      cleared,
      tool: parsedArgs.tool,
      scope: "tool",
    });
  }

  if (parsedArgs.server) {
    return jsonResult({
      cleared,
      server: parsedArgs.server,
      scope: "server",
    });
  }

  return jsonResult({
    cleared,
    scope: "all",
    previousSize: before,
  });
}

export function handleStatus(
  upstream: UpstreamManager,
  cache: CallCache,
  maxConcurrency: number,
  metaOnly: boolean,
  defaultDescriptionMaxLength: number | undefined,
  instanceIdentity: InstanceIdentity,
  args: unknown,
  listenerDiagnostics?: ListenerRuntimeDiagnostics,
  recipes?: Record<string, RecipeConfig>,
  responseStore?: ResponseStore,
  defaultOutputFormat?: OutputFormat,
  schemaCompression?: SchemaCompressionDiagnostics,
  toolPrefix?: string
): CallToolResult {
  const parsed = isRecord(args) ? args : {};
  const outputFormat = resolveOutputFormat(parsed, defaultOutputFormat);
  if (isToolErrorResult(outputFormat)) return outputFormat;
  const serverFilter = typeof parsed.server === "string" ? parsed.server : undefined;
  const includeDescriptions = parsed.descriptions === true;
  const includeRecommendations = parsed.recommendations !== false;
  const includeSessions = parsed.sessions === true;
  const descriptionMaxLength =
    typeof parsed.descriptionMaxLength === "number" && parsed.descriptionMaxLength > 0
      ? parsed.descriptionMaxLength
      : defaultDescriptionMaxLength && defaultDescriptionMaxLength > 0
        ? defaultDescriptionMaxLength
        : undefined;

  const serverNames = upstream.getServerNames();
  const failedServers = upstream.getFailedServers();
  const maybeToolSuite = upstream as UpstreamManager & {
    getToolSuiteStats?: () => { generation: number; lastChangeAt?: string };
  };
  const toolSuite = typeof maybeToolSuite.getToolSuiteStats === "function"
    ? maybeToolSuite.getToolSuiteStats()
    : { generation: 0 };

  const truncate = (desc: string | undefined): string | undefined => {
    if (!desc) return desc;
    if (!descriptionMaxLength || desc.length <= descriptionMaxLength) return desc;
    return desc.slice(0, descriptionMaxLength) + "...";
  };

  const servers = serverNames
    .filter((name) => !serverFilter || name === serverFilter)
    .map((name) => {
      const info = upstream.getServerInfo(name);
      const base: Record<string, unknown> = { name };

      if (info) {
        base.transport = info.transport;
        base.state = info.state;
        base.connectDurationMs = info.connectDurationMs;
        if (info.toolFilter) base.toolFilter = info.toolFilter;
        if (info.totalTools !== info.exposedTools) base.totalTools = info.totalTools;
        if (info.maxConcurrency) base.maxConcurrency = info.maxConcurrency;
        if (info.error) base.error = info.error;
        if (info.lastError) base.lastError = info.lastError;
        if (info.lastConnectedAt) base.lastConnectedAt = info.lastConnectedAt;
        if (info.lastFailureAt) base.lastFailureAt = info.lastFailureAt;
        if (info.consecutiveFailures !== undefined) base.consecutiveFailures = info.consecutiveFailures;
        if (info.reconnectAttempts !== undefined) base.reconnectAttempts = info.reconnectAttempts;
        if (info.nextRetryAt) base.nextRetryAt = info.nextRetryAt;
        if (info.toolSuiteGeneration !== undefined) base.toolSuiteGeneration = info.toolSuiteGeneration;
        if (info.lastToolSuiteChangeAt) base.lastToolSuiteChangeAt = info.lastToolSuiteChangeAt;
        if (info.addedTools) base.addedTools = info.addedTools;
        if (info.removedTools) base.removedTools = info.removedTools;
        if (info.changedTools) base.changedTools = info.changedTools;
      }

      if (includeDescriptions) {
        const toolsWithDesc = upstream.getToolsWithDescriptions(name).map((t) => ({
          name: t.name,
          ...(t.description !== undefined
            ? { description: truncate(t.description) }
            : {}),
        }));
        base.tools = toolsWithDesc;
        base.toolCount = toolsWithDesc.length;
      } else {
        const tools = upstream.getServerTools(name);
        base.tools = tools;
        base.toolCount = tools.length;
      }

      if (parsed.cacheEligibility === true) {
        base.cacheEligibility = upstream.getServerTools(name).map((tool) => {
          const reason = cache.getIneligibilityReason(
            tool, name, upstream.getToolDefinition(tool, name)?.annotations
          );
          return { tool, eligible: reason === undefined, ...(reason ? { reason } : {}) };
        });
      }

      return base;
    });

  const failed = failedServers
    .filter((failure) => !serverFilter || failure.name === serverFilter)
    .map((failure) => {
      const info = upstream.getServerInfo(failure.name);
      return {
        name: failure.name,
        error: failure.error,
        ...(info ? {
          transport: info.transport,
          state: info.state,
          connectDurationMs: info.connectDurationMs,
          ...(info.lastError ? { lastError: info.lastError } : {}),
          ...(info.lastConnectedAt ? { lastConnectedAt: info.lastConnectedAt } : {}),
          ...(info.lastFailureAt ? { lastFailureAt: info.lastFailureAt } : {}),
          ...(info.consecutiveFailures !== undefined ? { consecutiveFailures: info.consecutiveFailures } : {}),
          ...(info.reconnectAttempts !== undefined ? { reconnectAttempts: info.reconnectAttempts } : {}),
          ...(info.nextRetryAt ? { nextRetryAt: info.nextRetryAt } : {}),
          ...(info.toolSuiteGeneration !== undefined ? { toolSuiteGeneration: info.toolSuiteGeneration } : {}),
          ...(info.lastToolSuiteChangeAt ? { lastToolSuiteChangeAt: info.lastToolSuiteChangeAt } : {}),
        } : {}),
      };
    });

  if (serverFilter && servers.length === 0 && failed.length === 0) {
    const availableServers = [...serverNames, ...failedServers.map((failure) => failure.name)];
    const namespaceText = instanceIdentity.namespace
      ? ` (namespace: ${instanceIdentity.namespace})`
      : "";
    return errorResult(
      "server_not_found",
      `server "${serverFilter}" not found in this callmux instance${namespaceText}`,
      {
        server: serverFilter,
        availableServers,
        ...(instanceIdentity.namespace ? { namespace: instanceIdentity.namespace } : {}),
        instanceId: instanceIdentity.instanceId,
      }
    );
  }

  const wrappedServers = [...new Set([
    ...serverNames,
    ...failedServers.map((failure) => failure.name),
  ])].sort();
  const unhealthyServers = servers.filter((server) => server.state && server.state !== "connected");

  const recommendations: Array<{ when: string; use: string; note: string }> = [];
  const recipeSummaries = Object.entries(recipes ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, recipe]) => ({
      name,
      mode: recipe.mode,
      ...(recipe.description ? { description: recipe.description } : {}),
    }));

  const effectiveToolPrefix = toolPrefix ?? DEFAULT_TOOL_PREFIX;

  if (metaOnly) {
    recommendations.push({
      when: "Find the right downstream tool by task or keyword",
      use: metaToolName("search_tools", effectiveToolPrefix),
      note: "Search tools for compact signatures. Use includeSchema:true for full input schemas.",
    });
    recommendations.push({
      when: "Single downstream call in meta-only mode",
      use: metaToolName("call", effectiveToolPrefix),
      note: "Call one proxied tool by name with optional server hint.",
    });
  }
  recommendations.push(
    {
      when: "A response includes _callmux.ref",
      use: metaToolName("get_result", effectiveToolPrefix),
      note: "Page through the full stored result with optional search and field projection.",
    },
    {
      when: "Independent calls to different tools",
      use: metaToolName("parallel", effectiveToolPrefix),
      note: "Run unrelated calls concurrently.",
    },
    {
      when: "Same tool repeated with different arguments",
      use: metaToolName("batch", effectiveToolPrefix),
      note: "Fan out one tool across many input items. Use detail:\"brief\" to keep only failures inline.",
    },
    {
      when: "Later call depends on earlier output",
      use: metaToolName("pipeline", effectiveToolPrefix),
      note: "Map prior results into next-step arguments.",
    },
    {
      when: "Validate routing/arguments before execution",
      use: metaToolName("dry_run", effectiveToolPrefix),
      note: "Resolve refs and detect ambiguity without running downstream tools.",
    }
  );
  if (recipeSummaries.length > 0) {
    recommendations.push({
      when: "Repeat a configured multi-call workflow",
      use: metaToolName("recipe_run", effectiveToolPrefix),
      note: "Invoke named config recipes with runtime arguments.",
    });
  }
  if (wrappedServers.length > 1 && !serverFilter) {
    recommendations.push({
      when: "Avoid ambiguity across multiple wrapped servers",
      use: "server hint or qualified tool names",
      note: "Set server in meta-calls or use names like github__get_issue.",
    });
  }

  return jsonResult({
    status: failedServers.length > 0 || unhealthyServers.length > 0 ? "degraded" : "ok",
    mode: metaOnly ? "meta-only" : "standard",
    ...(effectiveToolPrefix !== DEFAULT_TOOL_PREFIX ? { toolPrefix: effectiveToolPrefix } : {}),
    ...(instanceIdentity.namespace ? { namespace: instanceIdentity.namespace } : {}),
    instanceId: instanceIdentity.instanceId,
    wrappedServers,
    servers,
    failedServers: failed,
    toolSuiteGeneration: toolSuite.generation,
    ...(toolSuite.lastChangeAt ? { lastToolSuiteChangeAt: toolSuite.lastChangeAt } : {}),
    totalTools: servers.reduce((sum, s) => sum + (s.toolCount as number), 0),
    cache: cache.stats(),
    ...(schemaCompression ? { schemaCompression } : {}),
    ...(responseStore ? { responseStore: responseStore.stats() } : {}),
    maxConcurrency,
    ...(recipeSummaries.length > 0
      ? { recipes: recipeSummaries, recipeCount: recipeSummaries.length }
      : {}),
    ...(includeSessions && listenerDiagnostics ? { listener: listenerDiagnostics } : {}),
    ...(includeRecommendations ? { recommendations } : {}),
  }, { outputFormat });
}
