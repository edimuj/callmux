import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve as resolvePath } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  Client,
  SSEClientTransport,
  StdioClientTransport,
  StreamableHTTPClientTransport,
  callClientTool,
  connectWithNegotiation,
  isModernProtocolError,
  isNonFallbackHttpConnectError,
  onToolsListChanged,
} from "./mcp-sdk/client.js";
import type {
  CallToolResult,
  PriorDiscovery,
  ProtocolEra,
  Tool,
  Transport,
} from "./mcp-sdk/types.js";
import { VERSION } from "./version.js";
import { errorResult } from "./results.js";
import { fetchWithoutUndiciTimeout } from "./http-fetch.js";
import { diffToolLists, type ToolListDiff } from "./tool-list.js";
import { listAllTools } from "./tool-discovery.js";
import { isHttpServerConfig, isStdioServerConfig } from "./types.js";
import type {
  InstanceIdentity,
  ServerConfig,
  ServerInfo,
  StdioServerConfig,
  HttpServerConfig,
  ReconnectPolicyConfig,
  ToolCallContext,
  UpstreamConnection,
  UpstreamConnectionFailure,
  ListenerRuntimeDiagnostics,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PRIOR_DISCOVERY_TTL_MS = 5 * 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 180_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1_000;
const DEFAULT_SESSION_CWD_IDLE_TTL_SECONDS = 600;
const DEFAULT_MAX_SCOPED_CLIENTS = 64;
const DEFAULT_MAX_SCOPED_CLIENTS_PER_SERVER = 16;
const DEFAULT_FILE_REF_MAX_BYTES = 1_000_000; // 1 MB
const HARD_FILE_REF_MAX_BYTES = 10_000_000; // 10 MB
const MAX_FILE_REFS_PER_CALL = 32;
const MAX_FILE_REF_TOTAL_BYTES_PER_CALL = 16_000_000; // 16 MB
const MAX_FILE_REF_READ_CONCURRENCY = 4;
const FILE_REF_READ_CHUNK_BYTES = 256 * 1024;
const MAX_ENV_REF_FILE_BYTES = 64 * 1024;
// Reference keys and their permitted companion keys. Used both to resolve refs
// and to detect a ref accidentally passed as a JSON-encoded string.
const FILE_REF_ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  $file: new Set(["$file", "maxBytes"]),
  $jsonFile: new Set(["$jsonFile", "maxBytes"]),
  $yamlFile: new Set(["$yamlFile", "maxBytes"]),
  $text: new Set(["$text"]),
};
const RECONNECT_INITIAL_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 10_000;
const RECONNECT_JITTER_RATIO = 0.2;

interface EffectiveReconnectPolicy {
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  maxAttempts: number | null;
  fastFailDuringBackoff: boolean;
}

export async function mapBounded<T, R>(
  items: T[],
  maxConcurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error("maxConcurrency must be a positive integer");
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(maxConcurrency, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await mapper(items[index], index);
      }
    }
  );

  await Promise.all(workers);
  return results;
}

type ToolSuiteChangeEvent = {
  server: string;
  generation: number;
  changedAt: string;
} & ToolListDiff;

interface AppliedToolSuite extends ToolListDiff {
  /** True when any tool was added, removed, or changed its definition. */
  changed: boolean;
  /** Set when the suite generation was bumped (first install or a change). */
  changedAt?: string;
}

/** Apply a server's `tools` allowlist to its full downstream catalog. */
function exposedToolsFor(config: ServerConfig, allTools: Tool[]): Tool[] {
  if (!config.tools) return allTools;
  const allowSet = new Set(config.tools);
  return allTools.filter((tool) => allowSet.has(tool.name));
}

interface ConnectedServer {
  name: string;
  config: ServerConfig;
  client: Client;
  transport: Transport;
  resolvedTransport: "stdio" | "streamable-http" | "sse";
  protocolVersion?: string;
  protocolEra?: ProtocolEra;
  allTools: Tool[];
  tools: Tool[];
  connectDurationMs: number;
}

interface UpstreamConnectOptions {
  directTools?: boolean;
  maxConcurrency?: number;
  connectTimeoutMs?: number;
  protocolProbeTimeoutMs?: number;
  reconnectPolicy?: ReconnectPolicyConfig;
  sessionCwdIdleTtlSeconds?: number;
  maxScopedClients?: number;
  maxScopedClientsPerServer?: number;
  fileReferenceRoots?: string[];
  strictStartup?: boolean;
}

interface CachedPriorDiscovery {
  fingerprint: string;
  prior: PriorDiscovery;
  recordedAtMs: number;
}

export interface PreparedToolCall {
  toolName: string;
  server: string;
  actualName: string;
  resolvedArguments?: Record<string, unknown>;
  /** MCP-declared safety hints used for cache and reconnect decisions. */
  annotations?: Tool["annotations"];
  /**
   * Argument paths the MCP client would JSON-stringify on the wire because the
   * target field is string-typed but received a structured value. Only set when
   * prepareToolCall is invoked with `modelClientCoercion` (dry run). See #43.
   */
  clientCoercions?: string[];
}

interface PrepareToolCallOptions {
  /**
   * Reproduce the MCP client's wire coercion (structured value → JSON string on
   * a string-typed field) before resolving file references, so a dry run models
   * the real wire path instead of the idealized object path.
   */
  modelClientCoercion?: boolean;
  /**
   * Top-level argument keys whose values came from an untrusted source (a
   * pipeline step's inputMapping) and must NOT be interpreted as $file/$jsonFile
   * /$text references during resolution. See resolveToolArguments.
   */
  opaqueArgumentKeys?: ReadonlySet<string>;
  /** Origin and session information used to enforce listener file-reference policy. */
  context?: ToolCallContext;
}

interface ScopedClient {
  client: Client;
  transport: Transport;
  tools: Set<string>;
  activeCalls: number;
  kind: "stdio-cwd" | "http-forward-headers";
  server: string;
  label: string;
  cwd?: string;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface ScopedClientLease {
  key: string;
  scoped: ScopedClient;
}

interface PendingScopedClient {
  promise: Promise<ScopedClient>;
  close: () => Promise<void>;
  waiters: number;
  settled: boolean;
}

interface ClientSelection {
  client: Client;
  scopedLease?: ScopedClientLease;
}

interface AdmissionWaiter {
  server: string;
  serverLimit: number;
  signal?: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  onAbort?: () => void;
}

class ToolCallWaitAbortedError extends Error {
  constructor(message = "tool call was aborted while waiting for shared downstream work") {
    super(message);
    this.name = "AbortError";
  }
}

class ScopedClientCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopedClientCapacityError";
  }
}

/** Persistent, service-wide admission with FIFO order among eligible waiters. */
class CallAdmissionController {
  private active = 0;
  private activeByServer = new Map<string, number>();
  private queue: AdmissionWaiter[] = [];
  private closed = false;

  constructor(private readonly globalLimit: number) {}

  acquire(
    server: string,
    serverLimit: number,
    signal?: AbortSignal
  ): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(
        new ToolCallWaitAbortedError(
          "tool call was aborted while waiting for downstream admission"
        )
      );
    }
    if (this.closed) return Promise.reject(new Error("upstream manager is closing"));

    return new Promise<() => void>((resolve, reject) => {
      const waiter: AdmissionWaiter = {
        server,
        serverLimit,
        signal,
        resolve,
        reject,
      };
      waiter.onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index === -1) return;
        this.queue.splice(index, 1);
        reject(
          new ToolCallWaitAbortedError(
            "tool call was aborted while waiting for downstream admission"
          )
        );
        this.drain();
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.queue.push(waiter);
      if (signal?.aborted) {
        waiter.onAbort();
        return;
      }
      this.drain();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.queue.splice(0);
    for (const waiter of waiters) {
      if (waiter.onAbort) {
        waiter.signal?.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(new Error("upstream manager is closing"));
    }
  }

  private drain(): void {
    while (!this.closed && this.active < this.globalLimit) {
      const index = this.queue.findIndex(
        (waiter) =>
          (this.activeByServer.get(waiter.server) ?? 0) < waiter.serverLimit
      );
      if (index === -1) return;

      const [waiter] = this.queue.splice(index, 1);
      if (waiter.onAbort) {
        waiter.signal?.removeEventListener("abort", waiter.onAbort);
      }
      this.active++;
      this.activeByServer.set(
        waiter.server,
        (this.activeByServer.get(waiter.server) ?? 0) + 1
      );
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
        const serverActive = Math.max(
          0,
          (this.activeByServer.get(waiter.server) ?? 0) - 1
        );
        if (serverActive === 0) this.activeByServer.delete(waiter.server);
        else this.activeByServer.set(waiter.server, serverActive);
        this.drain();
      });
    }
  }
}

function waitForSharedWork<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new ToolCallWaitAbortedError());

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(new ToolCallWaitAbortedError()));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    );
  });
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

interface FileReferenceResolutionState {
  listenerOrigin: boolean;
  signal?: AbortSignal;
  opaqueArgumentKeys?: ReadonlySet<string>;
  fileTasks: FileReferenceTask[];
  referenceCount: number;
  totalBytes: number;
}

interface FileReferenceTask {
  filePath: string;
  maxBytes: number;
  path: string;
  refKey: "$file" | "$jsonFile" | "$yamlFile";
  assign: (resolved: unknown) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ToolCallFailureCategory =
  | "timeout"
  | "protocol"
  | "transport"
  | "session"
  | "authorization"
  | "unknown";

interface NormalizedToolCallFailure {
  message: string;
  category: ToolCallFailureCategory;
  rootCause: string;
  retryable: boolean;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function collectErrorMessages(error: unknown): string[] {
  const seen = new Set<unknown>();
  const out: string[] = [];

  function visit(value: unknown): void {
    if (value === null || value === undefined) return;
    if (seen.has(value)) return;
    if (typeof value === "object") seen.add(value);

    if (value instanceof Error) {
      if (value.message) out.push(value.message);
      visit((value as { cause?: unknown }).cause);
      return;
    }

    if (typeof value === "string") {
      out.push(value);
      return;
    }

    if (isPlainObject(value)) {
      const maybeMessage = value.message;
      if (typeof maybeMessage === "string") {
        out.push(maybeMessage);
      }
      visit(value.cause);
      return;
    }

    out.push(String(value));
  }

  visit(error);
  return out.map((message) => normalizeWhitespace(message)).filter((message) => message.length > 0);
}

function stripErrorNoise(message: string): string {
  return message
    .replace(/tool call error:\s*/gi, "")
    .replace(/tool call failed for [`'"].+?[`'"]\s*:?/gi, "")
    .replace(/caused by:\s*/gi, "")
    .replace(/transport send error:\s*/gi, "")
    .replace(/\[[^\]]*?\]\s*error:\s*/gi, "")
    .replace(/transport\s+error:\s*/gi, "")
    .replace(/deserialize error:\s*/gi, "")
    .replace(/^\s*:\s*/, "")
    .trim();
}

function classifyToolCallFailure(text: string): ToolCallFailureCategory {
  const lower = text.toLowerCase();
  if (
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("deadline exceeded")
  ) {
    return "timeout";
  }
  if (
    lower.includes("jsonrpcmessage") ||
    lower.includes("json-rpc") ||
    lower.includes("jsonrpc") ||
    lower.includes("deserialize error") ||
    lower.includes("parse error") ||
    lower.includes("invalid response frame") ||
    lower.includes("header mismatch") ||
    lower.includes("unsupported protocol version") ||
    lower.includes("missing required client capability")
  ) {
    return "protocol";
  }
  // Session checks run before authorization/transport: a downstream may report
  // an expired session as "401: invalid session", but re-initializing the
  // connection (not re-auth) is what actually recovers it. Keep the patterns
  // server-agnostic — any session-based MCP server should land here (#55).
  if (
    lower.includes("invalid session") ||
    lower.includes("session not found") ||
    lower.includes("unknown session") ||
    lower.includes("no valid session") ||
    lower.includes("session is invalid") ||
    lower.includes("session closed") ||
    lower.includes("session expired") ||
    lower.includes("session has expired") ||
    lower.includes("bad session") ||
    lower.includes("missing session") ||
    lower.includes("mcp-session-id")
  ) {
    return "session";
  }
  if (
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("permission denied") ||
    lower.includes("authentication failed")
  ) {
    return "authorization";
  }
  if (
    lower.includes("transport send error") ||
    lower.includes("connection reset") ||
    lower.includes("socket hang up") ||
    lower.includes("broken pipe") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("ehostunreach")
  ) {
    return "transport";
  }
  return "unknown";
}

function defaultCategoryMessage(category: ToolCallFailureCategory): string {
  switch (category) {
    case "timeout":
      return "downstream call timed out";
    case "protocol":
      return "downstream protocol error";
    case "transport":
      return "downstream transport error";
    case "session":
      return "downstream session error";
    case "authorization":
      return "downstream authorization error";
    default:
      return "downstream tool call failed";
  }
}

function isRetryableToolCallFailure(category: ToolCallFailureCategory): boolean {
  return (
    category === "timeout" ||
    category === "transport" ||
    category === "session" ||
    category === "protocol"
  );
}

/**
 * Failures the downstream rejects before dispatching to the tool handler, so a
 * single reconnect-and-retry is side-effect-safe even for a mutating call. A
 * session error means the server refused the request at the session layer and
 * never executed it — unlike a timeout/transport drop, which may have run. This
 * lets writes (e.g. add_issue_comment) recover from an expired session without
 * the idempotency gate that protects them from double execution. See #55.
 */
function isPreExecutionFailure(category: ToolCallFailureCategory): boolean {
  return category === "session";
}

function annotationsAllowReplay(annotations?: Tool["annotations"]): boolean {
  return (
    annotations?.readOnlyHint === true ||
    annotations?.idempotentHint === true
  );
}

function executionStateForFailure(
  category: ToolCallFailureCategory
): "not_started" | "unknown" {
  return isPreExecutionFailure(category) ? "not_started" : "unknown";
}

function combineExecutionStates(
  ...states: Array<"not_started" | "unknown">
): "not_started" | "unknown" {
  return states.every((state) => state === "not_started")
    ? "not_started"
    : "unknown";
}

const SESSION_REAUTH_HINT =
  "The downstream session was invalid; callmux reconnected and retried once. " +
  "If this persists, the upstream server likely needs re-authentication or a fresh credential.";

const SESSION_CWD_UNRESOLVED_HINT =
  "callmux could not determine your session's working directory. Either pass " +
  "absolute paths, or have your MCP client advertise a filesystem root / send the " +
  "x-callmux-cwd header (the `callmux bridge --cwd` wrapper does this), or call " +
  "with an explicit cwd argument on parallel/batch/pipeline.";

function normalizeToolCallFailure(error: unknown): NormalizedToolCallFailure {
  const rawMessages = collectErrorMessages(error);
  const joined = rawMessages.join(" | ");
  const category = isModernProtocolError(error)
    ? "protocol"
    : classifyToolCallFailure(joined);

  const rootCandidates = rawMessages
    .flatMap((message) => message.split(/\s+\|\s+|\n+/))
    .map((message) => stripErrorNoise(message))
    .filter((message) => message.length > 0);
  const rootCause = rootCandidates[rootCandidates.length - 1] ?? "unknown failure";

  let message = rootCause;
  if (category !== "unknown" && !rootCause.toLowerCase().includes("timed out")) {
    message = `${defaultCategoryMessage(category)}: ${rootCause}`;
  }

  return {
    message,
    category,
    rootCause,
    retryable: isRetryableToolCallFailure(category),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaTypeIncludes(schema: Record<string, unknown>, type: string): boolean {
  const schemaType = schema.type;
  if (schemaType === type) return true;
  return Array.isArray(schemaType) && schemaType.includes(type);
}

function schemaArrayField(schema: Record<string, unknown>, field: string): Record<string, unknown>[] {
  const value = schema[field];
  if (!Array.isArray(value)) return [];
  return value.filter(isPlainObject);
}

function schemaProperties(schema: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return undefined;
  return schema.properties;
}

function schemaHasProperty(schema: unknown, property: string): boolean {
  const properties = schemaProperties(schema);
  return Boolean(properties && property in properties);
}

function schemaPropertyIncludesType(
  schema: unknown,
  property: string,
  type: string
): boolean {
  const propertySchema = schemaProperties(schema)?.[property];
  return isPlainObject(propertySchema) && schemaTypeIncludes(propertySchema, type);
}

function normalizeToolArgumentsForSchema(
  args: Record<string, unknown> | undefined,
  schema: unknown
): Record<string, unknown> | undefined {
  if (!args) return args;

  let normalized = args;
  if (
    isPlainObject(normalized.params) &&
    !schemaHasProperty(schema, "params") &&
    Object.keys(normalized).every((key) => key === "method" || key === "params")
  ) {
    normalized = { ...normalized.params };
  }

  if (
    schemaPropertyIncludesType(schema, "issues", "array") &&
    !("issues" in normalized)
  ) {
    for (const alias of ["issue", "issue_number", "number"]) {
      if (!(alias in normalized) || schemaHasProperty(schema, alias)) continue;
      const { [alias]: value, ...rest } = normalized;
      normalized = {
        ...rest,
        issues: Array.isArray(value) ? value : [value],
      };
      break;
    }
  }

  return normalized;
}

function coercePrimitiveForSchema(value: unknown, schema: Record<string, unknown>): unknown {
  if (typeof value !== "string") return value;

  if (schemaTypeIncludes(schema, "boolean")) {
    if (value === "true") return true;
    if (value === "false") return false;
  }

  const expectsInteger = schemaTypeIncludes(schema, "integer");
  const expectsNumber = schemaTypeIncludes(schema, "number");
  if (expectsInteger || expectsNumber) {
    const trimmed = value.trim();
    if (trimmed !== "") {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && (expectsNumber || Number.isInteger(numeric))) {
        return numeric;
      }
    }
  }

  return value;
}

function coerceValueForSchema(value: unknown, schema: unknown, inUnionBranch = false): unknown {
  if (!isPlainObject(schema)) return value;

  // A structured value (array/object) the client JSON-stringified onto a field
  // it failed to recognize as structured — e.g. an `anyOf: [number, number[]]`
  // union with no top-level `type: array`, where the client emits `"[1,2]"`
  // instead of `[1,2]`. Reverse it only when the *whole* node accepts the
  // structured shape but NOT a string, so a genuine string branch is never
  // touched. Skipped inside a union branch: the decision belongs to the parent
  // node, which can see every sibling branch (a lone `{type: array}` branch in
  // isolation would wrongly parse a value the union also accepts as a string).
  // See #35.
  if (!inUnionBranch) {
    const structured = parseStringifiedStructure(value, schema);
    if (structured !== value) {
      return coerceValueForSchema(structured, schema);
    }
  }

  const allOf = schemaArrayField(schema, "allOf");
  if (allOf.length > 0) {
    return allOf.reduce((current, nestedSchema) => coerceValueForSchema(current, nestedSchema), value);
  }

  for (const nestedSchema of [
    ...schemaArrayField(schema, "anyOf"),
    ...schemaArrayField(schema, "oneOf"),
  ]) {
    const coerced = coerceValueForSchema(value, nestedSchema, true);
    if (coerced !== value) return coerced;
  }

  const primitive = coercePrimitiveForSchema(value, schema);
  if (primitive !== value) return primitive;

  if (Array.isArray(value)) {
    const items = schema.items;
    if (!isPlainObject(items)) return value;
    let changed = false;
    const coercedItems = value.map((item) => {
      const coerced = coerceValueForSchema(item, items);
      if (coerced !== item) changed = true;
      return coerced;
    });
    return changed ? coercedItems : value;
  }

  if (!isPlainObject(value)) return value;

  const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
  const additionalProperties = isPlainObject(schema.additionalProperties)
    ? schema.additionalProperties
    : undefined;
  if (!properties && !additionalProperties) return value;

  let changed = false;
  const coerced: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    const propertySchema = properties?.[key] ?? additionalProperties;
    const nextValue = propertySchema
      ? coerceValueForSchema(nestedValue, propertySchema)
      : nestedValue;
    if (nextValue !== nestedValue) changed = true;
    coerced[key] = nextValue;
  }

  return changed ? coerced : value;
}

/** Collect every primitive `type` a schema (incl. allOf/anyOf/oneOf branches) permits. */
function schemaPermittedTypes(
  schema: Record<string, unknown>,
  types: Set<string> = new Set()
): Set<string> {
  const declared = schema.type;
  if (typeof declared === "string") {
    types.add(declared);
  } else if (Array.isArray(declared)) {
    for (const entry of declared) {
      if (typeof entry === "string") types.add(entry);
    }
  }
  for (const branch of [
    ...schemaArrayField(schema, "allOf"),
    ...schemaArrayField(schema, "anyOf"),
    ...schemaArrayField(schema, "oneOf"),
  ]) {
    schemaPermittedTypes(branch, types);
  }
  return types;
}

/** True when the schema accepts a string but not a structured (object/array) value. */
function schemaExpectsStringNotStructured(schema: Record<string, unknown>): boolean {
  const types = schemaPermittedTypes(schema);
  return types.has("string") && !types.has("object") && !types.has("array");
}

/** True when the schema accepts a structured (object/array) value but not a string. */
function schemaExpectsStructuredNotString(schema: Record<string, unknown>): boolean {
  const types = schemaPermittedTypes(schema);
  return !types.has("string") && (types.has("array") || types.has("object"));
}

/**
 * Reverse the client's wire coercion: when a structured value was
 * JSON-stringified onto a field the schema types as structured-but-not-string,
 * parse it back to the matching shape. Returns the original value unchanged when
 * the schema permits a string (ambiguous), the string isn't JSON, or the parsed
 * type doesn't match what the schema accepts.
 */
function parseStringifiedStructure(value: unknown, schema: Record<string, unknown>): unknown {
  if (typeof value !== "string") return value;
  if (!schemaExpectsStructuredNotString(schema)) return value;

  const trimmed = value.trim();
  const first = trimmed[0];
  if (first !== "[" && first !== "{") return value;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return value; // ordinary string that happens to start with a bracket
  }

  const types = schemaPermittedTypes(schema);
  if (Array.isArray(parsed) && types.has("array")) return parsed;
  if (isPlainObject(parsed) && types.has("object")) return parsed;
  return value;
}

/**
 * Model the MCP client's wire coercion. When the model emits a structured value
 * (object/array) onto a field the schema types as a string, the client
 * JSON-stringifies it before the call ever reaches callmux — so a literal
 * `{ "$file": "..." }` arrives as the string `'{"$file":"..."}'`. dry_run
 * receives arguments as a free-form object and would otherwise resolve the
 * idealized object path, diverging silently from the real wire (see #43). This
 * reproduces the client step so the resolution that follows matches production.
 * Returns the coerced value and records the paths it stringified.
 */
function simulateClientStringCoercion(
  value: unknown,
  schema: unknown,
  path: string,
  coercions: string[]
): unknown {
  if (!isPlainObject(schema)) return value;

  if (
    (isPlainObject(value) || Array.isArray(value)) &&
    schemaExpectsStringNotStructured(schema)
  ) {
    coercions.push(path);
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = schema.items;
    if (!isPlainObject(items)) return value;
    let changed = false;
    const next = value.map((item, index) => {
      const coerced = simulateClientStringCoercion(item, items, `${path}[${index}]`, coercions);
      if (coerced !== item) changed = true;
      return coerced;
    });
    return changed ? next : value;
  }

  if (!isPlainObject(value)) return value;

  const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
  const additionalProperties = isPlainObject(schema.additionalProperties)
    ? schema.additionalProperties
    : undefined;
  if (!properties && !additionalProperties) return value;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    const propertySchema = properties?.[key] ?? additionalProperties;
    const coerced = propertySchema
      ? simulateClientStringCoercion(nested, propertySchema, `${path}.${key}`, coercions)
      : nested;
    if (coerced !== nested) changed = true;
    next[key] = coerced;
  }
  return changed ? next : value;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  if (timeoutMs <= 0) return promise;

  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Manages connections to downstream MCP servers.
 * "Upstream" from callmux's perspective — these are the servers we proxy to.
 */
export class UpstreamManager {
  private clients = new Map<string, Client>();
  private transports = new Map<string, Transport>();
  private sessionClients = new Map<string, ScopedClient>();
  private sessionClientConnects = new Map<string, PendingScopedClient>();
  private reconnects = new Map<string, Promise<boolean>>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private immediateReconnectServers = new Set<string>();
  private connectionGenerations = new Map<string, number>();
  private serverConfigs = new Map<string, ServerConfig>();
  private toolsByServer = new Map<string, Tool[]>();
  private directTools = false;
  private toolMap = new Map<string, { server: string; tool: Tool }>();
  private unqualifiedToolMap = new Map<string, { server: string; tool: Tool } | null>();
  private exposedToolsByServer = new Map<string, Set<string>>();
  private failedConnections: UpstreamConnectionFailure[] = [];
  private serverInfoMap = new Map<string, ServerInfo>();
  private serverConcurrency = new Map<string, number>();
  private toolSuiteGeneration = 0;
  private lastToolSuiteChangeAt: string | undefined;
  private removedTools = new Map<string, { server: string; tool: string; lastSeenAt: string; removedAt: string; alternatives: string[] }>();
  private toolSuiteSubscribers = new Set<(event: ToolSuiteChangeEvent) => void>();
  private pendingToolRefreshes = new WeakSet<Client>();
  private toolRefreshes = new WeakMap<Client, { rerun: boolean }>();
  private instanceIdentity: InstanceIdentity = { instanceId: "unknown" };
  private connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS;
  private protocolProbeTimeoutMs: number | undefined;
  private priorDiscoveries = new Map<string, CachedPriorDiscovery>();
  private reconnectPolicy: EffectiveReconnectPolicy = {
    initialDelayMs: RECONNECT_INITIAL_DELAY_MS,
    maxDelayMs: RECONNECT_MAX_DELAY_MS,
    jitterRatio: RECONNECT_JITTER_RATIO,
    maxAttempts: null,
    fastFailDuringBackoff: true,
  };
  private sessionCwdIdleTtlMs = DEFAULT_SESSION_CWD_IDLE_TTL_SECONDS * 1000;
  private maxScopedClients = DEFAULT_MAX_SCOPED_CLIENTS;
  private maxScopedClientsPerServer = DEFAULT_MAX_SCOPED_CLIENTS_PER_SERVER;
  private fileReferenceRoots: string[] = [];
  private unresolvedSessionCwdCounts = new Map<string, number>();
  private unresolvedSessionCwdWarned = new Set<string>();
  private closing = false;
  private lifecycleGeneration = 0;
  private callAdmission: CallAdmissionController;

  constructor(private callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    this.callAdmission = new CallAdmissionController(20);
  }

  private effectiveCallTimeoutMs(server: string, context?: ToolCallContext): number {
    return context?.timeoutMs ?? this.serverConfigs.get(server)?.callTimeoutMs ?? this.callTimeoutMs;
  }

  private normalizeReconnectPolicy(
    policy?: ReconnectPolicyConfig
  ): EffectiveReconnectPolicy {
    const initialDelayMs = policy?.initialDelayMs ?? RECONNECT_INITIAL_DELAY_MS;
    const maxDelayMs = policy?.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
    return {
      initialDelayMs,
      maxDelayMs: Math.max(initialDelayMs, maxDelayMs),
      jitterRatio: policy?.jitterRatio ?? RECONNECT_JITTER_RATIO,
      maxAttempts: policy?.maxAttempts === undefined ? null : policy.maxAttempts,
      fastFailDuringBackoff: policy?.fastFailDuringBackoff ?? true,
    };
  }

  subscribeToolSuiteChanges(callback: (event: ToolSuiteChangeEvent) => void): () => void {
    this.toolSuiteSubscribers.add(callback);
    return () => {
      this.toolSuiteSubscribers.delete(callback);
    };
  }

  private emitToolSuiteChange(event: ToolSuiteChangeEvent): void {
    for (const subscriber of this.toolSuiteSubscribers) {
      subscriber(event);
    }
  }

  setInstanceIdentity(identity: InstanceIdentity): void {
    this.instanceIdentity = identity;
  }

  getInstanceIdentity(): InstanceIdentity {
    return this.instanceIdentity;
  }

  private async resetConnectionState(): Promise<void> {
    this.closing = true;
    this.lifecycleGeneration++;
    this.callAdmission.close();
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    for (const scoped of this.sessionClients.values()) {
      if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
    }
    const closePending = this.closePendingSessionClientConnects();
    await Promise.all(
      [
        ...Array.from(this.clients.entries()).map(([name, client]) =>
          this.closeQuietly(client, this.transports.get(name))
        ),
        ...Array.from(this.sessionClients.values()).map(({ client, transport }) =>
          this.closeQuietly(client, transport)
        ),
        closePending,
      ]
    );
    this.clients.clear();
    this.transports.clear();
    this.sessionClients.clear();
    this.sessionClientConnects.clear();
    this.reconnects.clear();
    this.reconnectAttempts.clear();
    this.immediateReconnectServers.clear();
    this.connectionGenerations.clear();
    this.serverConfigs.clear();
    this.toolsByServer.clear();
    this.toolMap.clear();
    this.unqualifiedToolMap.clear();
    this.exposedToolsByServer.clear();
    this.removedTools.clear();
    this.serverInfoMap.clear();
    this.serverConcurrency.clear();
    this.priorDiscoveries.clear();
    this.protocolProbeTimeoutMs = undefined;
    this.maxScopedClients = DEFAULT_MAX_SCOPED_CLIENTS;
    this.maxScopedClientsPerServer = DEFAULT_MAX_SCOPED_CLIENTS_PER_SERVER;
    this.fileReferenceRoots = [];
    this.closing = false;
  }

  private async closeQuietly(client?: Client, transport?: Transport): Promise<void> {
    const stdioChild = this.stdioChildProcess(transport);
    const closeClient = (client as { close?: () => Promise<void> | void } | undefined)?.close;
    if (closeClient) {
      try {
        await withTimeout(
          Promise.resolve(closeClient.call(client)),
          DEFAULT_CLOSE_TIMEOUT_MS,
          "downstream client close"
        );
      } catch {
        await this.forceCloseStdioChild(stdioChild);
      }
    }
    const closeTransport = (transport as { close?: () => Promise<void> | void } | undefined)?.close;
    if (closeTransport) {
      try {
        await withTimeout(
          Promise.resolve(closeTransport.call(transport)),
          DEFAULT_CLOSE_TIMEOUT_MS,
          "downstream transport close"
        );
      } catch {
        await this.forceCloseStdioChild(stdioChild);
      }
    }
    await this.forceCloseStdioChild(this.stdioChildProcess(transport) ?? stdioChild);
  }

  private async closePendingSessionClientConnects(): Promise<void> {
    const pending = Array.from(new Set(this.sessionClientConnects.values()));
    this.sessionClientConnects.clear();
    await Promise.all(
      pending.map(async (entry) => {
        await entry.close().catch(() => undefined);
        await withTimeout(
          entry.promise.then(() => undefined, () => undefined),
          DEFAULT_CLOSE_TIMEOUT_MS,
          "pending session client close"
        ).catch(() => undefined);
      })
    );
  }

  private stdioChildProcess(transport?: Transport): ChildProcess | undefined {
    const candidate = (transport as { _process?: ChildProcess } | undefined)?._process;
    return candidate && typeof candidate.kill === "function" ? candidate : undefined;
  }

  private isChildProcessAlive(child?: ChildProcess): boolean {
    return Boolean(child && child.exitCode === null && child.signalCode === null);
  }

  private async forceCloseStdioChild(child?: ChildProcess): Promise<void> {
    if (!this.isChildProcessAlive(child)) return;
    try {
      child?.stdin?.end();
    } catch {}

    try {
      child?.kill("SIGTERM");
    } catch {}
    await this.waitForChildClose(child, 250);

    if (!this.isChildProcessAlive(child)) return;
    try {
      child?.kill("SIGKILL");
    } catch {}
    await this.waitForChildClose(child, 250);
  }

  private async waitForChildClose(child: ChildProcess | undefined, timeoutMs: number): Promise<void> {
    if (!this.isChildProcessAlive(child)) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      new Promise<void>((resolve) => {
        child?.once("close", () => resolve());
        child?.once("exit", () => resolve());
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  private async resolveStdioEnvironment(
    config: StdioServerConfig
  ): Promise<Record<string, string>> {
    const env = { ...process.env, ...config.env } as Record<string, string>;
    for (const [key, ref] of Object.entries(config.envRefs ?? {})) {
      if (ref.startsWith("env:")) {
        const name = ref.slice("env:".length);
        const value = process.env[name];
        if (value === undefined || value.length === 0) {
          throw new Error(
            `stdio envRefs.${key} references missing or empty environment variable "${name}"`
          );
        }
        env[key] = value;
        continue;
      }
      if (ref.startsWith("file:")) {
        const filePath = ref.slice("file:".length);
        const canonical = await realpath(resolvePath(filePath));
        const bytes = await this.readOpenedRegularFileBounded(
          canonical,
          MAX_ENV_REF_FILE_BYTES,
          `stdio envRefs.${key}`,
          filePath
        );
        const value = bytes.toString("utf8").replace(/\r?\n$/, "");
        if (value.length === 0) {
          throw new Error(`stdio envRefs.${key} resolved to an empty file`);
        }
        env[key] = value;
        continue;
      }
      // Config loading validates refs, but programmatic callers can construct a
      // StdioServerConfig directly. Keep the runtime boundary fail-closed too.
      throw new Error(`stdio envRefs.${key} must use env:<NAME> or file:<PATH>`);
    }
    return env;
  }

  private async createStdioTransport(
    config: StdioServerConfig,
    cwd?: string
  ): Promise<Transport> {
    return new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: await this.resolveStdioEnvironment(config),
      cwd: cwd ?? config.cwd,
      stderr: "inherit",
    });
  }

  private staticHeadersSansForwarded(
    headers: Record<string, string> | undefined,
    forwardedHeaders: Record<string, string> | undefined
  ): Record<string, string> {
    const forwardedNames = new Set(Object.keys(forwardedHeaders ?? {}).map((name) => name.toLowerCase()));
    return Object.fromEntries(
      Object.entries(headers ?? {}).filter(([name]) => !forwardedNames.has(name.toLowerCase()))
    );
  }

  private mergedHttpHeaders(
    config: HttpServerConfig,
    forwardedHeaders?: Record<string, string>
  ): Record<string, string> | undefined {
    const headers = {
      ...this.staticHeadersSansForwarded(config.headers, forwardedHeaders),
      ...(forwardedHeaders ?? {}),
    };
    return Object.keys(headers).length > 0 ? headers : undefined;
  }

  private createHttpTransport(
    config: HttpServerConfig,
    forwardedHeaders?: Record<string, string>
  ): Transport {
    const url = new URL(config.url);
    const headers = this.mergedHttpHeaders(config, forwardedHeaders);
    const opts = {
      ...(headers ? { requestInit: { headers } } : undefined),
      fetch: fetchWithoutUndiciTimeout,
    };

    if (config.transport === "sse") {
      return new SSEClientTransport(url, opts);
    }

    return new StreamableHTTPClientTransport(url, opts);
  }

  private resolveProtocolProbeTimeoutMs(connectTimeoutMs: number): number {
    if (this.protocolProbeTimeoutMs !== undefined && this.protocolProbeTimeoutMs > 0) {
      return this.protocolProbeTimeoutMs;
    }
    return Math.min(
      DEFAULT_PROTOCOL_PROBE_TIMEOUT_MS,
      Math.max(1_000, Math.floor(connectTimeoutMs * 0.75))
    );
  }

  private createMcpClient(mode: "auto" | "legacy", connectTimeoutMs: number): Client {
    if (mode === "legacy") {
      return new Client(
        { name: "callmux", version: VERSION },
        { capabilities: {}, versionNegotiation: { mode: "legacy" } }
      );
    }
    return new Client(
      { name: "callmux", version: VERSION },
      {
        capabilities: {},
        versionNegotiation: {
          mode: "auto",
          probe: { timeoutMs: this.resolveProtocolProbeTimeoutMs(connectTimeoutMs) },
        },
      }
    );
  }

  private priorDiscoveryFingerprint(config: ServerConfig): string {
    if (isHttpServerConfig(config)) {
      return JSON.stringify({
        type: "http",
        url: config.url,
        transport: config.transport ?? "streamable-http",
      });
    }
    return JSON.stringify({
      type: "stdio",
      command: config.command,
      args: config.args ?? [],
      cwd: config.cwd,
    });
  }

  private getCachedPriorDiscovery(
    name: string,
    config: ServerConfig
  ): PriorDiscovery | undefined {
    const entry = this.priorDiscoveries.get(name);
    if (!entry) return undefined;
    if (
      entry.fingerprint !== this.priorDiscoveryFingerprint(config) ||
      Date.now() - entry.recordedAtMs >= DEFAULT_PRIOR_DISCOVERY_TTL_MS
    ) {
      this.priorDiscoveries.delete(name);
      return undefined;
    }
    return entry.prior;
  }

  private recordPriorDiscovery(
    name: string,
    config: ServerConfig,
    client: Client
  ): void {
    const era = client.getProtocolEra();
    const discover = client.getDiscoverResult();
    let prior: PriorDiscovery | undefined;
    if (era === "modern" && discover) {
      prior = { kind: "modern", discover };
    } else if (era === "legacy") {
      prior = { kind: "legacy" };
    }
    if (!prior) return;
    this.priorDiscoveries.set(name, {
      fingerprint: this.priorDiscoveryFingerprint(config),
      prior,
      recordedAtMs: Date.now(),
    });
  }

  private async connectClientWithPrior(
    name: string,
    config: ServerConfig,
    connectTimeoutMs: number,
    createTransport: () => Promise<Transport> | Transport,
    label: string,
    onAttempt?: (client: Client, transport: Transport) => void
  ): Promise<{ client: Client; transport: Transport }> {
    const cachedPrior = this.getCachedPriorDiscovery(name, config);
    let transport = await createTransport();
    let client = this.createMcpClient("auto", connectTimeoutMs);
    onAttempt?.(client, transport);
    const firstAttempt = connectWithNegotiation(
      client,
      transport,
      cachedPrior ? { prior: cachedPrior } : undefined
    );
    firstAttempt.catch(() => undefined);
    try {
      await withTimeout(firstAttempt, connectTimeoutMs, label);
      this.recordPriorDiscovery(name, config, client);
      return { client, transport };
    } catch (error) {
      if (!cachedPrior) {
        await this.closeQuietly(client, transport);
        await withTimeout(
          firstAttempt.then(() => undefined, () => undefined),
          DEFAULT_CLOSE_TIMEOUT_MS,
          "downstream probe cleanup"
        ).catch(() => undefined);
        throw error;
      }
      this.priorDiscoveries.delete(name);
      await this.closeQuietly(client, transport);
      await withTimeout(
        firstAttempt.then(() => undefined, () => undefined),
        DEFAULT_CLOSE_TIMEOUT_MS,
        "downstream probe cleanup"
      ).catch(() => undefined);
      transport = await createTransport();
      client = this.createMcpClient("auto", connectTimeoutMs);
      onAttempt?.(client, transport);
      const retryAttempt = connectWithNegotiation(client, transport);
      retryAttempt.catch(() => undefined);
      try {
        await withTimeout(retryAttempt, connectTimeoutMs, label);
        this.recordPriorDiscovery(name, config, client);
        return { client, transport };
      } catch (retryError) {
        await this.closeQuietly(client, transport);
        await withTimeout(
          retryAttempt.then(() => undefined, () => undefined),
          DEFAULT_CLOSE_TIMEOUT_MS,
          "downstream probe cleanup"
        ).catch(() => undefined);
        throw retryError;
      }
    }
  }

  private async connectWithFallback(
    name: string,
    config: HttpServerConfig,
    connectTimeoutMs: number,
    forwardedHeaders?: Record<string, string>,
    onAttempt?: (client: Client, transport: Transport) => void
  ): Promise<{ transport: Transport; client: Client; resolvedTransport: "streamable-http" | "sse" }> {
    if (config.transport === "sse") {
      const transport = this.createHttpTransport(config, forwardedHeaders);
      const client = this.createMcpClient("legacy", connectTimeoutMs);
      onAttempt?.(client, transport);
      await withTimeout(
        connectWithNegotiation(client, transport),
        connectTimeoutMs,
        `"${name}" connect`
      );
      return { transport, client, resolvedTransport: "sse" };
    }

    if (config.transport === "streamable-http") {
      const connected = await this.connectClientWithPrior(
        name,
        config,
        connectTimeoutMs,
        () => this.createHttpTransport(config, forwardedHeaders),
        `"${name}" connect`,
        onAttempt
      );
      return {
        transport: connected.transport,
        client: connected.client,
        resolvedTransport: "streamable-http",
      };
    }

    // Try streamable-http first, fall back to SSE
    let transport: Transport | undefined;
    let client: Client | undefined;
    const headers = this.mergedHttpHeaders(config, forwardedHeaders);
    const httpOpts = {
      ...(headers ? { requestInit: { headers } } : undefined),
      fetch: fetchWithoutUndiciTimeout,
    };
    try {
      const connected = await this.connectClientWithPrior(
        name,
        config,
        connectTimeoutMs,
        () => new StreamableHTTPClientTransport(new URL(config.url), httpOpts),
        `"${name}" streamable-http connect`,
        (attemptClient, attemptTransport) => {
          client = attemptClient;
          transport = attemptTransport;
          onAttempt?.(attemptClient, attemptTransport);
        }
      );
      return {
        transport: connected.transport,
        client: connected.client,
        resolvedTransport: "streamable-http",
      };
    } catch (error) {
      await this.closeQuietly(client, transport);
      if (isNonFallbackHttpConnectError(error)) {
        throw error;
      }
      process.stderr.write(`[callmux] "${name}": streamable-http failed, trying SSE fallback\n`);
      const sseTransport = new SSEClientTransport(new URL(config.url), httpOpts);
      const sseClient = this.createMcpClient("legacy", connectTimeoutMs);
      onAttempt?.(sseClient, sseTransport);
      await withTimeout(
        connectWithNegotiation(sseClient, sseTransport),
        connectTimeoutMs,
        `"${name}" SSE connect`
      );
      return { transport: sseTransport, client: sseClient, resolvedTransport: "sse" };
    }
  }

  private async connectOne(
    name: string,
    config: ServerConfig,
    connectTimeoutMs: number
  ): Promise<ConnectedServer> {
    const startTime = performance.now();
    let transport: Transport | undefined;
    let client: Client | undefined;
    let resolvedTransport: "stdio" | "streamable-http" | "sse" = "stdio";
    try {
      if (isHttpServerConfig(config)) {
        const result = await this.connectWithFallback(name, config, connectTimeoutMs);
        transport = result.transport;
        client = result.client;
        resolvedTransport = result.resolvedTransport;
      } else {
        const result = await this.connectClientWithPrior(
          name,
          config,
          connectTimeoutMs,
          () => this.createStdioTransport(config),
          `"${name}" connect`,
          (attemptClient, attemptTransport) => {
            client = attemptClient;
            transport = attemptTransport;
          }
        );
        transport = result.transport;
        client = result.client;
      }

      // The downstream may change its catalog at any time (e.g. a deploy
      // behind a long-lived HTTP session that never reconnects); re-list it in
      // place. Keep notifications pending until this same client is installed.
      const connectedClient = client;
      onToolsListChanged(connectedClient, () => {
        this.refreshServerTools(name, connectedClient);
      });

      const { tools: allTools } = await withTimeout(
        listAllTools(client, connectTimeoutMs),
        connectTimeoutMs,
        `"${name}" listTools`
      );

      const tools = exposedToolsFor(config, allTools);
      const protocolVersion = client.getNegotiatedProtocolVersion();
      const protocolEra = client.getProtocolEra();

      const connectDurationMs = Math.round(performance.now() - startTime);
      return {
        name,
        config,
        client,
        transport,
        resolvedTransport,
        protocolVersion,
        protocolEra,
        allTools,
        tools,
        connectDurationMs,
      };
    } catch (error) {
      await this.closeQuietly(client, transport);
      throw error;
    }
  }

  private resolvedTransportFor(
    config: ServerConfig,
    resolvedTransport?: "stdio" | "streamable-http" | "sse"
  ): "stdio" | "streamable-http" | "sse" {
    if (resolvedTransport) return resolvedTransport;
    if (!isHttpServerConfig(config)) return "stdio";
    return config.transport ?? "streamable-http";
  }

  /** Configured sub-server prefix for a server (default: the server key). */
  private displayPrefix(server: string): string {
    const configured = this.serverConfigs.get(server)?.prefix;
    return configured !== undefined ? configured : server;
  }

  /** Flattened tool name honoring the server's configured prefix override. */
  private aliasedName(server: string, toolName: string): string {
    const prefix = this.displayPrefix(server);
    return prefix === "" ? toolName : `${prefix}__${toolName}`;
  }

  private rebuildToolIndexes(): void {
    this.toolMap.clear();
    this.unqualifiedToolMap.clear();
    const useAliases = !this.directTools && this.serverConfigs.size > 1;

    // First pass: tally desired (alias-honoring) names so we can detect when a
    // shortened/dropped prefix would make two distinct tools collide.
    const desiredCounts = new Map<string, number>();
    if (useAliases) {
      for (const [server, tools] of this.toolsByServer) {
        for (const tool of tools) {
          const name = this.aliasedName(server, tool.name);
          desiredCounts.set(name, (desiredCounts.get(name) ?? 0) + 1);
        }
      }
    }

    // Second pass: assign names. Contested aliases fall back to the full
    // server-name prefix (always unique) so we never silently shadow a tool.
    for (const [server, tools] of this.toolsByServer) {
      for (const tool of tools) {
        const fullName = `${server}__${tool.name}`;
        let qualifiedName = this.directTools
          ? fullName
          : useAliases ? this.aliasedName(server, tool.name) : tool.name;
        if (
          useAliases &&
          (desiredCounts.get(qualifiedName) ?? 0) > 1 &&
          qualifiedName !== fullName
        ) {
          process.stderr.write(
            `[callmux] tool-name collision on "${qualifiedName}"; ` +
              `falling back to full prefix "${fullName}" for server "${server}"\n`
          );
          qualifiedName = fullName;
        }
        const existing = this.toolMap.get(qualifiedName);
        if (existing && (existing.server !== server || existing.tool.name !== tool.name)) {
          process.stderr.write(
            `[callmux] tool-name collision on "${qualifiedName}" between ` +
              `"${existing.server}" and "${server}"; skipping the latter to avoid shadowing\n`
          );
          continue;
        }
        this.toolMap.set(qualifiedName, { server, tool });
        this.indexUnqualifiedTool(server, tool);
      }
    }
  }

  private upsertFailedConnection(
    name: string,
    config: ServerConfig,
    error: string
  ): void {
    const existing = this.failedConnections.findIndex((failure) => failure.name === name);
    const next = { name, config, error };
    if (existing === -1) {
      this.failedConnections.push(next);
    } else {
      this.failedConnections[existing] = next;
    }
  }

  private clearFailedConnection(name: string): void {
    this.failedConnections = this.failedConnections.filter((failure) => failure.name !== name);
  }

  private installConnectedServer(connected: ConnectedServer): void {
    const {
      name,
      config,
      client,
      transport,
      resolvedTransport,
      protocolVersion,
      protocolEra,
      allTools,
      tools,
      connectDurationMs,
    } = connected;
    const oldClient = this.clients.get(name);
    const oldTransport = this.transports.get(name);
    const suite = this.applyToolSuite(name, tools);
    const generation = (this.connectionGenerations.get(name) ?? 0) + 1;
    this.connectionGenerations.set(name, generation);

    client.onclose = () => {
      if (this.closing || this.connectionGenerations.get(name) !== generation) return;
      process.stderr.write(`[callmux] Server "${name}" disconnected\n`);
      const info = this.serverInfoMap.get(name);
      if (info) {
        this.serverInfoMap.set(name, {
          ...info,
          state: "disconnected",
          error: "transport closed",
          lastError: "transport closed",
          lastFailureAt: new Date().toISOString(),
          consecutiveFailures: (info.consecutiveFailures ?? 0) + 1,
        });
      }
      this.immediateReconnectServers.add(name);
      this.scheduleReconnect(name);
    };

    client.onerror = (err) => {
      process.stderr.write(`[callmux] Server "${name}" error: ${err.message}\n`);
    };

    this.clients.set(name, client);
    this.transports.set(name, transport);
    if (config.maxConcurrency) {
      this.serverConcurrency.set(name, config.maxConcurrency);
    } else {
      this.serverConcurrency.delete(name);
    }
    this.serverInfoMap.set(name, {
      transport: this.resolvedTransportFor(config, resolvedTransport),
      ...(protocolVersion ? { protocolVersion } : {}),
      ...(protocolEra ? { protocolEra } : {}),
      state: "connected",
      connectDurationMs: connectDurationMs ?? 0,
      totalTools: allTools.length,
      exposedTools: tools.length,
      ...(config.tools ? { toolFilter: config.tools } : {}),
      ...(config.maxConcurrency ? { maxConcurrency: config.maxConcurrency } : {}),
      lastConnectedAt: new Date().toISOString(),
      consecutiveFailures: 0,
      ...this.toolSuiteInfo(suite),
    });
    this.clearFailedConnection(name);
    this.reconnectAttempts.delete(name);
    this.immediateReconnectServers.delete(name);

    if (oldClient && oldClient !== client) {
      void this.closeQuietly(oldClient, oldTransport);
    }
    this.emitToolSuiteChangeIfAny(name, suite);
    if (this.pendingToolRefreshes.delete(client)) {
      this.refreshServerTools(name, client);
    }
  }

  /**
   * Replace a server's exposed tools and rebuild the indexes. Bumps the suite
   * generation on the first install or when any tool was added, removed, or
   * changed its definition (schema, description, …).
   */
  private applyToolSuite(name: string, tools: Tool[]): AppliedToolSuite {
    const previous = this.toolsByServer.get(name);
    const diff = diffToolLists(previous ?? [], tools);
    const changed =
      diff.addedTools.length > 0 ||
      diff.removedTools.length > 0 ||
      diff.changedTools.length > 0;
    let changedAt: string | undefined;
    if (!previous?.length || changed) {
      changedAt = new Date().toISOString();
      this.toolSuiteGeneration += 1;
      this.lastToolSuiteChangeAt = changedAt;
      for (const tool of diff.addedTools) {
        this.removedTools.delete(`${name}__${tool}`);
      }
      const alternatives = tools.map((tool) => tool.name).sort();
      for (const tool of diff.removedTools) {
        this.removedTools.set(`${name}__${tool}`, {
          server: name,
          tool,
          lastSeenAt: this.serverInfoMap.get(name)?.lastConnectedAt ?? changedAt,
          removedAt: changedAt,
          alternatives,
        });
      }
    }

    this.toolsByServer.set(name, tools);
    this.exposedToolsByServer.set(
      name,
      new Set(tools.map((tool) => tool.name))
    );
    this.rebuildToolIndexes();
    return { ...diff, changed, changedAt };
  }

  private toolSuiteInfo(suite: AppliedToolSuite): Pick<
    ServerInfo,
    "toolSuiteGeneration" | "lastToolSuiteChangeAt" | "addedTools" | "removedTools" | "changedTools"
  > {
    return {
      toolSuiteGeneration: this.toolSuiteGeneration,
      ...(this.lastToolSuiteChangeAt ? { lastToolSuiteChangeAt: this.lastToolSuiteChangeAt } : {}),
      ...(suite.addedTools.length > 0 ? { addedTools: suite.addedTools } : {}),
      ...(suite.removedTools.length > 0 ? { removedTools: suite.removedTools } : {}),
      ...(suite.changedTools.length > 0 ? { changedTools: suite.changedTools } : {}),
    };
  }

  private emitToolSuiteChangeIfAny(name: string, suite: AppliedToolSuite): void {
    if (!suite.changed || !suite.changedAt) return;
    this.emitToolSuiteChange({
      server: name,
      generation: this.toolSuiteGeneration,
      changedAt: suite.changedAt,
      addedTools: suite.addedTools,
      removedTools: suite.removedTools,
      changedTools: suite.changedTools,
    });
  }

  /**
   * Re-list a connected server's tools after it sent
   * notifications/tools/list_changed, updating the catalog in place (no
   * reconnect). Notifications arriving mid-refresh coalesce into one re-run.
   */
  private refreshServerTools(name: string, client: Client): void {
    if (this.closing) return;
    if (this.clients.get(name) !== client) {
      this.pendingToolRefreshes.add(client);
      return;
    }
    const inFlight = this.toolRefreshes.get(client);
    if (inFlight) {
      inFlight.rerun = true;
      return;
    }
    const state = { rerun: false };
    this.toolRefreshes.set(client, state);
    void (async () => {
      do {
        state.rerun = false;
        if (this.closing || this.clients.get(name) !== client) return;
        let allTools: Tool[];
        try {
          ({ tools: allTools } = await withTimeout(
            listAllTools(client, this.connectTimeoutMs),
            this.connectTimeoutMs,
            `"${name}" listTools`
          ));
        } catch (error) {
          process.stderr.write(
            `[callmux] Warning: tools refresh failed "${name}": ${errorMessage(error)}\n`
          );
          return;
        }
        const config = this.serverConfigs.get(name);
        if (this.closing || this.clients.get(name) !== client || !config) return;
        const tools = exposedToolsFor(config, allTools);
        const suite = this.applyToolSuite(name, tools);
        if (!suite.changed) continue;
        const info = this.serverInfoMap.get(name);
        if (info) {
          const next: ServerInfo = {
            ...info,
            totalTools: allTools.length,
            exposedTools: tools.length,
          };
          delete next.addedTools;
          delete next.removedTools;
          delete next.changedTools;
          this.serverInfoMap.set(name, { ...next, ...this.toolSuiteInfo(suite) });
        }
        process.stderr.write(
          `[callmux] Tools changed on "${name}": ` +
            `+${suite.addedTools.length} -${suite.removedTools.length} ~${suite.changedTools.length}\n`
        );
        this.emitToolSuiteChangeIfAny(name, suite);
      } while (state.rerun);
    })().finally(() => {
      this.toolRefreshes.delete(client);
    });
  }

  private reconnectDelayMs(attempts: number): number {
    const base = Math.min(
      this.reconnectPolicy.maxDelayMs,
      this.reconnectPolicy.initialDelayMs * (2 ** Math.max(0, attempts))
    );
    if (this.reconnectPolicy.jitterRatio <= 0) return base;
    const jitter = base * this.reconnectPolicy.jitterRatio;
    return Math.max(0, Math.round(base - jitter + Math.random() * jitter * 2));
  }

  private scheduleReconnect(name: string): void {
    if (this.closing) return;
    if (this.reconnects.has(name) || this.reconnectTimers.has(name)) return;
    const config = this.serverConfigs.get(name);
    if (!config) return;

    const attempts = this.reconnectAttempts.get(name) ?? 0;
    if (
      this.reconnectPolicy.maxAttempts !== null &&
      attempts >= this.reconnectPolicy.maxAttempts
    ) {
      const info = this.serverInfoMap.get(name);
      this.serverInfoMap.set(name, {
        transport: info?.transport ?? this.resolvedTransportFor(config),
        state: "failed",
        connectDurationMs: info?.connectDurationMs ?? 0,
        totalTools: info?.totalTools ?? 0,
        exposedTools: info?.exposedTools ?? 0,
        ...(info?.toolFilter ? { toolFilter: info.toolFilter } : {}),
        ...(info?.maxConcurrency ? { maxConcurrency: info.maxConcurrency } : {}),
        error: info?.error ?? "reconnect attempts exhausted",
        lastError: info?.lastError ?? info?.error ?? "reconnect attempts exhausted",
        ...(info?.lastConnectedAt ? { lastConnectedAt: info.lastConnectedAt } : {}),
        lastFailureAt: info?.lastFailureAt ?? new Date().toISOString(),
        consecutiveFailures: info?.consecutiveFailures ?? attempts,
        reconnectAttempts: attempts,
      });
      return;
    }

    const delayMs = this.reconnectDelayMs(attempts);
    const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    const info = this.serverInfoMap.get(name);
    this.serverInfoMap.set(name, {
      transport: info?.transport ?? this.resolvedTransportFor(config),
      state: "reconnecting",
      connectDurationMs: info?.connectDurationMs ?? 0,
      totalTools: info?.totalTools ?? 0,
      exposedTools: info?.exposedTools ?? 0,
      ...(info?.toolFilter ? { toolFilter: info.toolFilter } : {}),
      ...(info?.maxConcurrency ? { maxConcurrency: info.maxConcurrency } : {}),
      ...(info?.error ? { error: info.error } : {}),
      ...(info?.lastError ? { lastError: info.lastError } : {}),
      ...(info?.lastConnectedAt ? { lastConnectedAt: info.lastConnectedAt } : {}),
      ...(info?.lastFailureAt ? { lastFailureAt: info.lastFailureAt } : {}),
      ...(info?.consecutiveFailures ? { consecutiveFailures: info.consecutiveFailures } : {}),
      ...(info?.toolSuiteGeneration ? { toolSuiteGeneration: info.toolSuiteGeneration } : {}),
      ...(info?.lastToolSuiteChangeAt ? { lastToolSuiteChangeAt: info.lastToolSuiteChangeAt } : {}),
      reconnectAttempts: attempts,
      nextRetryAt,
    });

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(name);
      void this.reconnectServer(name, "background");
    }, delayMs);
    timer.unref?.();
    this.reconnectTimers.set(name, timer);
  }

  private retireFailedCallClient(
    server: string,
    client: Client | undefined,
    category: ToolCallFailureCategory,
    message: string,
    scopedKey?: string
  ): void {
    if (!client) return;
    if (!["timeout", "transport", "session", "protocol"].includes(category)) return;

    if (scopedKey) {
      const scoped = this.sessionClients.get(scopedKey);
      if (!scoped || scoped.client !== client) return;
      if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
      this.sessionClients.delete(scopedKey);
      void this.closeQuietly(scoped.client, scoped.transport);
      return;
    }

    if (this.clients.get(server) !== client) return;
    const transport = this.transports.get(server);
    this.connectionGenerations.set(
      server,
      (this.connectionGenerations.get(server) ?? 0) + 1
    );

    const config = this.serverConfigs.get(server);
    const info = this.serverInfoMap.get(server);
    if (info || config) {
      const failedAt = new Date().toISOString();
      this.serverInfoMap.set(server, {
        transport: info?.transport ?? (config ? this.resolvedTransportFor(config) : "stdio"),
        state: "disconnected",
        connectDurationMs: info?.connectDurationMs ?? 0,
        totalTools: info?.totalTools ?? 0,
        exposedTools: info?.exposedTools ?? 0,
        ...(info?.toolFilter ? { toolFilter: info.toolFilter } : {}),
        ...(info?.maxConcurrency ? { maxConcurrency: info.maxConcurrency } : {}),
        error: message,
        lastError: message,
        ...(info?.lastConnectedAt ? { lastConnectedAt: info.lastConnectedAt } : {}),
        lastFailureAt: failedAt,
        consecutiveFailures: (info?.consecutiveFailures ?? 0) + 1,
        ...(info?.reconnectAttempts ? { reconnectAttempts: info.reconnectAttempts } : {}),
        ...(info?.toolSuiteGeneration ? { toolSuiteGeneration: info.toolSuiteGeneration } : {}),
        ...(info?.lastToolSuiteChangeAt ? { lastToolSuiteChangeAt: info.lastToolSuiteChangeAt } : {}),
      });
    }

    void this.closeQuietly(client, transport);
    this.immediateReconnectServers.add(server);
    this.scheduleReconnect(server);
  }

  private async reconnectServer(
    name: string,
    trigger: "background" | "call",
    signal?: AbortSignal
  ): Promise<boolean> {
    const existing = this.reconnects.get(name);
    if (existing) return waitForSharedWork(existing, signal);
    if (signal?.aborted) throw new ToolCallWaitAbortedError();

    const config = this.serverConfigs.get(name);
    if (!config) return false;

    const timer = this.reconnectTimers.get(name);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(name);
    }
    const lifecycleGeneration = this.lifecycleGeneration;

    const promise = (async () => {
      let attempts = this.reconnectAttempts.get(name) ?? 0;
      if (
        this.reconnectPolicy.maxAttempts !== null &&
        attempts >= this.reconnectPolicy.maxAttempts &&
        trigger === "background"
      ) {
        return false;
      }
      if (
        this.reconnectPolicy.maxAttempts !== null &&
        attempts >= this.reconnectPolicy.maxAttempts &&
        trigger === "call"
      ) {
        attempts = 0;
      }

      attempts++;
      this.reconnectAttempts.set(name, attempts);
      const previous = this.serverInfoMap.get(name);
      this.serverInfoMap.set(name, {
        transport: previous?.transport ?? this.resolvedTransportFor(config),
        state: "reconnecting",
        connectDurationMs: previous?.connectDurationMs ?? 0,
        totalTools: previous?.totalTools ?? 0,
        exposedTools: previous?.exposedTools ?? 0,
        ...(previous?.toolFilter ? { toolFilter: previous.toolFilter } : {}),
        ...(previous?.maxConcurrency ? { maxConcurrency: previous.maxConcurrency } : {}),
        ...(previous?.error ? { error: previous.error } : {}),
        ...(previous?.lastError ? { lastError: previous.lastError } : {}),
        ...(previous?.lastConnectedAt ? { lastConnectedAt: previous.lastConnectedAt } : {}),
        ...(previous?.lastFailureAt ? { lastFailureAt: previous.lastFailureAt } : {}),
        ...(previous?.consecutiveFailures ? { consecutiveFailures: previous.consecutiveFailures } : {}),
        ...(previous?.toolSuiteGeneration ? { toolSuiteGeneration: previous.toolSuiteGeneration } : {}),
        ...(previous?.lastToolSuiteChangeAt ? { lastToolSuiteChangeAt: previous.lastToolSuiteChangeAt } : {}),
        reconnectAttempts: attempts,
      });

      let shouldSchedule = false;
      try {
        const connected = await this.connectOne(name, config, this.connectTimeoutMs);
        if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
          await this.closeQuietly(connected.client, connected.transport);
          return false;
        }
        this.installConnectedServer(connected);
        const info = this.serverInfoMap.get(name);
        const protocolLabel = connected.protocolEra
          ? ` [${connected.protocolEra}${connected.protocolVersion ? ` ${connected.protocolVersion}` : ""}]`
          : "";
        process.stderr.write(
          `[callmux] Reconnected "${name}"${protocolLabel}: ${info?.exposedTools ?? connected.tools.length} tools\n`
        );
        return true;
      } catch (error) {
        const message = errorMessage(error);
        if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
          return false;
        }
        const exhausted =
          this.reconnectPolicy.maxAttempts !== null &&
          attempts >= this.reconnectPolicy.maxAttempts;
        const previousInfo = this.serverInfoMap.get(name);
        const failedAt = new Date().toISOString();
        this.serverInfoMap.set(name, {
          transport: previousInfo?.transport ?? this.resolvedTransportFor(config),
          state: exhausted ? "failed" : "disconnected",
          connectDurationMs: previousInfo?.connectDurationMs ?? 0,
          totalTools: previousInfo?.totalTools ?? 0,
          exposedTools: previousInfo?.exposedTools ?? 0,
          ...(previousInfo?.toolFilter ? { toolFilter: previousInfo.toolFilter } : {}),
          ...(previousInfo?.maxConcurrency ? { maxConcurrency: previousInfo.maxConcurrency } : {}),
          error: message,
          lastError: message,
          ...(previousInfo?.lastConnectedAt ? { lastConnectedAt: previousInfo.lastConnectedAt } : {}),
          lastFailureAt: failedAt,
          consecutiveFailures: (previousInfo?.consecutiveFailures ?? 0) + 1,
          ...(previousInfo?.toolSuiteGeneration ? { toolSuiteGeneration: previousInfo.toolSuiteGeneration } : {}),
          ...(previousInfo?.lastToolSuiteChangeAt ? { lastToolSuiteChangeAt: previousInfo.lastToolSuiteChangeAt } : {}),
          reconnectAttempts: attempts,
        });
        this.upsertFailedConnection(name, config, message);
        shouldSchedule = !exhausted;
        process.stderr.write(
          `[callmux] Warning: reconnect failed "${name}": ${message}\n`
        );
        return false;
      } finally {
        this.reconnects.delete(name);
        if (shouldSchedule && !this.closing) {
          this.scheduleReconnect(name);
        }
      }
    })();

    this.reconnects.set(name, promise);
    return waitForSharedWork(promise, signal);
  }

  private downstreamUnavailable(server: string, toolName: string): CallToolResult {
    const info = this.serverInfoMap.get(server);
    return errorResult(
      "downstream_unavailable",
      `server "${server}" is not available for tool "${toolName}"`,
      {
        server,
        tool: toolName,
        retryable: true,
        safeToRetry: true,
        executionState: "not_started",
        ...(info?.state ? { state: info.state } : {}),
        ...(info?.lastError ?? info?.error ? { lastError: info.lastError ?? info.error } : {}),
        ...(info?.lastFailureAt ? { lastFailureAt: info.lastFailureAt } : {}),
        ...(info?.lastConnectedAt ? { lastConnectedAt: info.lastConnectedAt } : {}),
        ...(info?.consecutiveFailures !== undefined
          ? { consecutiveFailures: info.consecutiveFailures }
          : {}),
        ...(info?.reconnectAttempts !== undefined
          ? { reconnectAttempts: info.reconnectAttempts }
          : {}),
        ...(info?.nextRetryAt ? { nextRetryAt: info.nextRetryAt } : {}),
      }
    );
  }

  private sessionClientKey(server: string, scope: string): string {
    return `${server}\0${scope}`;
  }

  private deleteSessionClientIfCurrent(key: string, scoped: ScopedClient): boolean {
    if (this.sessionClients.get(key) !== scoped) return false;
    this.sessionClients.delete(key);
    return true;
  }

  private forwardedHeaderFingerprint(headers: Record<string, string>): string {
    return Object.entries(headers)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => {
        const digest = createHash("sha256").update(value).digest("hex");
        return `${name}=sha256:${digest}`;
      })
      .join("&");
  }

  private forwardedHeadersForServer(
    server: string,
    context?: ToolCallContext
  ): Record<string, string> | undefined {
    const config = this.serverConfigs.get(server);
    if (!config || !isHttpServerConfig(config) || !config.forwardHeaders?.length) {
      return undefined;
    }

    const forwarded: Record<string, string> = {};
    for (const header of config.forwardHeaders) {
      const value = context?.forwardedHeaders?.[header.toLowerCase()];
      if (value !== undefined) {
        forwarded[header] = value;
      }
    }

    return Object.keys(forwarded).length > 0 ? forwarded : undefined;
  }

  private forwardedHeaderScope(
    server: string,
    context?: ToolCallContext
  ): string | undefined {
    const headers = this.forwardedHeadersForServer(server, context);
    if (!headers) return undefined;
    return `headers:${this.forwardedHeaderFingerprint(headers)}`;
  }

  private serverUsesSessionCwd(server: string): boolean {
    const config = this.serverConfigs.get(server);
    return Boolean(config && isStdioServerConfig(config) && config.cwdMode !== "global");
  }

  /**
   * True when a session-cwd server is configured to refuse calls that arrive
   * without a resolvable session cwd, rather than silently running them in
   * callmux's own cwd. See issue #33.
   */
  private serverRequiresSessionCwd(server: string): boolean {
    const config = this.serverConfigs.get(server);
    return Boolean(
      config &&
        isStdioServerConfig(config) &&
        config.cwdMode !== "global" &&
        config.requireSessionCwd
    );
  }

  /**
   * True when the downstream call already carries its own absolute working
   * directory (tokenlean and most path-tools expose a `cwd` arg). In that case
   * there's no relative-path-vs-$HOME hazard even without a session cwd, so the
   * requireSessionCwd guard must let it through. See issue #33.
   */
  private callCarriesExplicitCwd(args: Record<string, unknown> | undefined): boolean {
    if (!args) return false;
    const candidate = args.cwd ?? args.workingDirectory;
    return typeof candidate === "string" && isAbsolute(candidate.trim());
  }

  /** The cwd a session-cwd server's global fallback client actually inherits. */
  private globalCwdFor(server: string): string {
    const config = this.serverConfigs.get(server);
    const configured = config && isStdioServerConfig(config) ? config.cwd : undefined;
    return configured ?? process.cwd();
  }

  /**
   * Record (and, for enforced servers, warn once per session about) a call to a
   * session-cwd server that arrived without a resolvable session cwd. Keeps the
   * silent-$HOME fallback diagnosable instead of invisible. See issue #33.
   */
  private noteUnresolvedSessionCwd(
    server: string,
    context: ToolCallContext | undefined,
    warn: boolean
  ): void {
    this.unresolvedSessionCwdCounts.set(
      server,
      (this.unresolvedSessionCwdCounts.get(server) ?? 0) + 1
    );
    if (!warn) return;
    const key = `${context?.sessionId ?? "?"}\0${server}`;
    if (this.unresolvedSessionCwdWarned.has(key)) return;
    this.unresolvedSessionCwdWarned.add(key);
    process.stderr.write(
      `[callmux] "${server}" uses session cwd but none was resolved for this session ` +
        `(no roots, no x-callmux-cwd header, no _meta.callmux.cwd); ` +
        `refusing rather than running relative paths against ${this.globalCwdFor(server)}. ` +
        `See issue #33.\n`
    );
  }

  getUnresolvedSessionCwdCounts(): Record<string, number> | undefined {
    if (this.unresolvedSessionCwdCounts.size === 0) return undefined;
    return Object.fromEntries(this.unresolvedSessionCwdCounts);
  }

  private shouldUseSessionCwd(server: string, context?: ToolCallContext): context is ToolCallContext & { cwd: string } {
    return Boolean(context?.cwd && this.serverUsesSessionCwd(server));
  }

  usesSessionCwd(toolName: string, serverHint?: string): boolean {
    const resolved = this.resolveServer(toolName, serverHint);
    if (!resolved || "error" in resolved) return false;
    return this.serverUsesSessionCwd(resolved.server);
  }

  cacheScopeForCall(
    toolName: string,
    serverHint?: string,
    context?: ToolCallContext
  ): string | undefined {
    const resolved = this.resolveServer(toolName, serverHint);
    if (!resolved || "error" in resolved) return undefined;

    const scopeParts: string[] = [];
    if (context?.cwd && this.serverUsesSessionCwd(resolved.server)) {
      scopeParts.push(`cwd:${context.cwd}`);
    }
    const forwardedScope = this.forwardedHeaderScope(resolved.server, context);
    if (forwardedScope) scopeParts.push(forwardedScope);
    return scopeParts.length > 0 ? scopeParts.join("\0") : undefined;
  }

  getScopedStdioClientDiagnostics(): ListenerRuntimeDiagnostics["scopedStdioClients"]["items"] {
    return Array.from(this.sessionClients.entries())
      .filter(([, scoped]) => scoped.kind === "stdio-cwd")
      .map(([key, scoped]) => {
        const separator = key.indexOf("\0");
        const server = separator === -1 ? key : key.slice(0, separator);
        return {
          server,
          cwd: scoped.cwd ?? (separator === -1 ? "" : key.slice(separator + 1)),
          activeCalls: scoped.activeCalls,
          idle: scoped.activeCalls === 0,
        };
      })
      .sort((left, right) =>
        left.server === right.server
          ? left.cwd.localeCompare(right.cwd)
          : left.server.localeCompare(right.server)
      );
  }

  private scopedClientKeys(server?: string): Set<string> {
    const keys = new Set<string>();
    const prefix = server === undefined ? undefined : `${server}\0`;
    for (const key of this.sessionClients.keys()) {
      if (prefix === undefined || key.startsWith(prefix)) keys.add(key);
    }
    for (const key of this.sessionClientConnects.keys()) {
      if (prefix === undefined || key.startsWith(prefix)) keys.add(key);
    }
    return keys;
  }

  private evictOldestIdleScopedClient(server?: string): Promise<void> | undefined {
    const prefix = server === undefined ? undefined : `${server}\0`;
    const candidate = Array.from(this.sessionClients.entries())
      .filter(
        ([key, scoped]) =>
          (prefix === undefined || key.startsWith(prefix)) &&
          scoped.activeCalls === 0 &&
          !this.sessionClientConnects.has(key)
      )
      .sort((left, right) => left[1].lastUsedAt - right[1].lastUsedAt)[0];
    if (!candidate) return undefined;

    const [key, scoped] = candidate;
    if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
    if (!this.deleteSessionClientIfCurrent(key, scoped)) return undefined;
    return this.closeQuietly(scoped.client, scoped.transport);
  }

  /**
   * Reserve logical capacity before starting any asynchronous connection work.
   * Evicted clients are removed synchronously, then fully closed before the new
   * transport is created. Active and connecting clients are never evicted.
   */
  private reserveScopedClientCapacity(server: string): Promise<void>[] {
    const closes: Promise<void>[] = [];
    const perServerLimit =
      this.serverConfigs.get(server)?.maxScopedClients ?? this.maxScopedClientsPerServer;

    while (this.scopedClientKeys(server).size >= perServerLimit) {
      const close = this.evictOldestIdleScopedClient(server);
      if (!close) {
        throw new ScopedClientCapacityError(
          `scoped client capacity exhausted for server "${server}" ` +
            `(${perServerLimit}); all scoped clients are active or connecting`
        );
      }
      closes.push(close);
    }

    while (this.scopedClientKeys().size >= this.maxScopedClients) {
      const close = this.evictOldestIdleScopedClient();
      if (!close) {
        throw new ScopedClientCapacityError(
          `global scoped client capacity exhausted (${this.maxScopedClients}); ` +
            `all scoped clients are active or connecting`
        );
      }
      closes.push(close);
    }

    return closes;
  }

  private refreshSessionClientIdleTimer(
    key: string,
    server: string,
    label: string,
    scoped: ScopedClient
  ): void {
    if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
    if (this.sessionCwdIdleTtlMs <= 0) return;

    scoped.idleTimer = setTimeout(() => {
      if (this.sessionClients.get(key) !== scoped) return;
      if (scoped.activeCalls > 0) return;
      this.deleteSessionClientIfCurrent(key, scoped);
      void this.closeQuietly(scoped.client, scoped.transport);
      process.stderr.write(`[callmux] Session-scoped server "${server}" idle timeout (${label})\n`);
    }, this.sessionCwdIdleTtlMs);
    scoped.idleTimer.unref?.();
  }

  private closeSessionClientAfterCall(
    key: string,
    scoped: ScopedClient
  ): void {
    if (this.sessionCwdIdleTtlMs !== 0) return;
    if (scoped.activeCalls > 0) return;
    if (!this.deleteSessionClientIfCurrent(key, scoped)) return;
    void this.closeQuietly(scoped.client, scoped.transport);
  }

  private acquireSessionClient(scoped: ScopedClient): void {
    if (scoped.idleTimer) {
      clearTimeout(scoped.idleTimer);
      scoped.idleTimer = undefined;
    }
    scoped.lastUsedAt = Date.now();
    scoped.activeCalls++;
  }

  private releaseSessionClient(scoped: ScopedClient): void {
    scoped.activeCalls = Math.max(0, scoped.activeCalls - 1);
    scoped.lastUsedAt = Date.now();
  }

  private cleanupPendingScopedClient(
    key: string,
    pending: PendingScopedClient
  ): void {
    if (!pending.settled || pending.waiters > 0) return;
    if (this.sessionClientConnects.get(key) === pending) {
      this.sessionClientConnects.delete(key);
    }
  }

  private retireUnclaimedPendingScopedClient(
    key: string,
    pending: PendingScopedClient
  ): void {
    if (!pending.settled || pending.waiters > 0) return;
    const scoped = this.sessionClients.get(key);
    if (!scoped || scoped.activeCalls > 0) return;
    if (this.sessionCwdIdleTtlMs === 0) {
      this.closeSessionClientAfterCall(key, scoped);
    } else {
      this.refreshSessionClientIdleTimer(key, scoped.server, scoped.label, scoped);
    }
  }

  private trackPendingScopedClient(
    key: string,
    pending: PendingScopedClient
  ): void {
    void pending.promise.then(() => {
      pending.settled = true;
      this.cleanupPendingScopedClient(key, pending);
      this.retireUnclaimedPendingScopedClient(key, pending);
    }, () => {
      pending.settled = true;
      this.cleanupPendingScopedClient(key, pending);
    });
  }

  private async awaitPendingScopedClient(
    key: string,
    pending: PendingScopedClient,
    signal?: AbortSignal
  ): Promise<ScopedClient> {
    pending.waiters++;
    try {
      const scoped = await waitForSharedWork(pending.promise, signal);
      this.acquireSessionClient(scoped);
      return scoped;
    } finally {
      pending.waiters = Math.max(0, pending.waiters - 1);
      this.cleanupPendingScopedClient(key, pending);
      this.retireUnclaimedPendingScopedClient(key, pending);
    }
  }

  private releaseScopedClientLease(lease: ScopedClientLease): void {
    const { key, scoped } = lease;
    this.releaseSessionClient(scoped);
    // The key may now belong to a replacement generation. Never decrement,
    // schedule, or close that replacement on behalf of an older call.
    if (this.sessionClients.get(key) !== scoped) return;
    if (this.sessionCwdIdleTtlMs === 0) {
      this.closeSessionClientAfterCall(key, scoped);
    } else {
      this.refreshSessionClientIdleTimer(key, scoped.server, scoped.label, scoped);
    }
  }

  private validateSessionToolSurface(
    server: string,
    cwd: string,
    allTools: Tool[]
  ): Set<string> {
    const available = new Set(allTools.map((tool) => tool.name));
    const expected = this.exposedToolsByServer.get(server);
    if (!expected) return available;

    const missing = Array.from(expected).filter((tool) => !available.has(tool));
    if (missing.length > 0) {
      throw new Error(
        `session-scoped server "${server}" at cwd "${cwd}" did not expose expected tool(s): ${missing.join(", ")}`
      );
    }

    return available;
  }

  private async getSessionClient(
    server: string,
    cwd: string,
    signal?: AbortSignal
  ): Promise<ScopedClient | null> {
    if (signal?.aborted) throw new ToolCallWaitAbortedError();
    const config = this.serverConfigs.get(server);
    if (!config || !isStdioServerConfig(config)) return null;

    const key = this.sessionClientKey(server, `cwd:${cwd}`);
    const existing = this.sessionClients.get(key);
    if (existing) {
      this.acquireSessionClient(existing);
      return existing;
    }

    const connecting = this.sessionClientConnects.get(key);
    if (connecting) {
      return this.awaitPendingScopedClient(key, connecting, signal);
    }

    const evictionCloses = this.reserveScopedClientCapacity(server);
    const lifecycleGeneration = this.lifecycleGeneration;
    let transport: Transport | undefined;
    let client: Client | undefined;
    const promise = (async () => {
      await Promise.all(evictionCloses);
      if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
        throw new Error(`session-scoped server "${server}" connect became stale`);
      }
      try {
        const connected = await this.connectClientWithPrior(
          server,
          config,
          this.connectTimeoutMs,
          async () => {
            if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
              throw new Error(`session-scoped server "${server}" connect became stale`);
            }
            return this.createStdioTransport(config, cwd);
          },
          `"${server}" connect (${cwd})`,
          (attemptClient, attemptTransport) => {
            client = attemptClient;
            transport = attemptTransport;
          }
        );
        client = connected.client;
        transport = connected.transport;
        const { tools: allTools } = await withTimeout(
          listAllTools(client, this.connectTimeoutMs),
          this.connectTimeoutMs,
          `"${server}" listTools (${cwd})`
        );
        const tools = this.validateSessionToolSurface(server, cwd, allTools);
        const scoped: ScopedClient = {
          client,
          transport,
          tools,
          activeCalls: 0,
          kind: "stdio-cwd",
          server,
          label: cwd,
          cwd,
          lastUsedAt: Date.now(),
        };
        if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
          throw new Error(`session-scoped server "${server}" connect became stale`);
        }
        this.sessionClients.set(key, scoped);

        client.onclose = () => {
          if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
          this.deleteSessionClientIfCurrent(key, scoped);
          process.stderr.write(`[callmux] Session-scoped server "${server}" disconnected (${cwd})\n`);
        };
        client.onerror = (err) => {
          process.stderr.write(`[callmux] Session-scoped server "${server}" error (${cwd}): ${err.message}\n`);
        };

        return scoped;
      } catch (error) {
        await this.closeQuietly(client, transport);
        throw error;
      }
    })();

    const pending: PendingScopedClient = {
      promise,
      close: () => this.closeQuietly(client, transport),
      waiters: 0,
      settled: false,
    };
    this.sessionClientConnects.set(key, pending);
    this.trackPendingScopedClient(key, pending);
    return this.awaitPendingScopedClient(key, pending, signal);
  }

  private async getForwardedHeaderClient(
    server: string,
    forwardedHeaders: Record<string, string>,
    signal?: AbortSignal
  ): Promise<ScopedClient | null> {
    if (signal?.aborted) throw new ToolCallWaitAbortedError();
    const config = this.serverConfigs.get(server);
    if (!config || !isHttpServerConfig(config)) return null;

    const scope = this.forwardedHeaderFingerprint(forwardedHeaders);
    const key = this.sessionClientKey(server, `headers:${scope}`);
    const existing = this.sessionClients.get(key);
    if (existing) {
      this.acquireSessionClient(existing);
      return existing;
    }

    const connecting = this.sessionClientConnects.get(key);
    if (connecting) {
      return this.awaitPendingScopedClient(key, connecting, signal);
    }

    const evictionCloses = this.reserveScopedClientCapacity(server);
    const label = `forwarded headers: ${Object.keys(forwardedHeaders).sort().join(", ")}`;
    const lifecycleGeneration = this.lifecycleGeneration;
    let transport: Transport | undefined;
    let client: Client | undefined;
    const promise = (async () => {
      try {
        await Promise.all(evictionCloses);
        if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
          throw new Error(`session-scoped server "${server}" connect became stale`);
        }
        const connected = await this.connectWithFallback(
          server,
          config,
          this.connectTimeoutMs,
          forwardedHeaders,
          (attemptClient, attemptTransport) => {
            client = attemptClient;
            transport = attemptTransport;
          }
        );
        transport = connected.transport;
        client = connected.client;
        const { tools: allTools } = await withTimeout(
          listAllTools(client, this.connectTimeoutMs),
          this.connectTimeoutMs,
          `"${server}" listTools (${label})`
        );
        const tools = this.validateSessionToolSurface(server, label, allTools);
        const scoped: ScopedClient = {
          client,
          transport,
          tools,
          activeCalls: 0,
          kind: "http-forward-headers",
          server,
          label,
          lastUsedAt: Date.now(),
        };
        if (this.closing || this.lifecycleGeneration !== lifecycleGeneration) {
          throw new Error(`session-scoped server "${server}" connect became stale`);
        }
        this.sessionClients.set(key, scoped);

        client.onclose = () => {
          if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
          this.deleteSessionClientIfCurrent(key, scoped);
          process.stderr.write(`[callmux] Session-scoped server "${server}" disconnected (${label})\n`);
        };
        client.onerror = (err) => {
          process.stderr.write(`[callmux] Session-scoped server "${server}" error (${label}): ${err.message}\n`);
        };

        return scoped;
      } catch (error) {
        await this.closeQuietly(client, transport);
        throw error;
      }
    })();

    const pending: PendingScopedClient = {
      promise,
      close: () => this.closeQuietly(client, transport),
      waiters: 0,
      settled: false,
    };
    this.sessionClientConnects.set(key, pending);
    this.trackPendingScopedClient(key, pending);
    return this.awaitPendingScopedClient(key, pending, signal);
  }

  private async clientForCall(
    server: string,
    toolName: string,
    context?: ToolCallContext
  ): Promise<ClientSelection | { error: CallToolResult } | undefined> {
    if (context?.signal?.aborted) throw new ToolCallWaitAbortedError();
    const forwardedHeaders = this.forwardedHeadersForServer(server, context);
    if (forwardedHeaders) {
      const scoped = await this.getForwardedHeaderClient(
        server,
        forwardedHeaders,
        context?.signal
      );
      if (scoped) {
        return {
          client: scoped.client,
          scopedLease: {
            key: this.sessionClientKey(server, `headers:${this.forwardedHeaderFingerprint(forwardedHeaders)}`),
            scoped,
          },
        };
      }
    }

    if (this.shouldUseSessionCwd(server, context)) {
      const scoped = await this.getSessionClient(server, context.cwd, context.signal);
      if (scoped) {
        return {
          client: scoped.client,
          scopedLease: {
            key: this.sessionClientKey(server, `cwd:${context.cwd}`),
            scoped,
          },
        };
      }
    }

    const info = this.serverInfoMap.get(server);
    const allowImmediateReconnect = this.immediateReconnectServers.delete(server);
    if (info && info.state !== "connected") {
      if (
        this.reconnectPolicy.fastFailDuringBackoff &&
        !context?.forceReconnect &&
        !allowImmediateReconnect &&
        info.nextRetryAt &&
        Date.parse(info.nextRetryAt) > Date.now() &&
        info.error !== "transport closed"
      ) {
        return { error: this.downstreamUnavailable(server, toolName) };
      }
      const reconnected = await this.reconnectServer(server, "call", context?.signal);
      if (!reconnected) {
        return { error: this.downstreamUnavailable(server, toolName) };
      }
    }

    const client = this.clients.get(server);
    return client ? { client } : undefined;
  }

  async connect(
    servers: Record<string, ServerConfig>,
    options: UpstreamConnectOptions = {}
  ): Promise<UpstreamConnection[]> {
    await this.resetConnectionState();

    const entries = Object.entries(servers);
    const activeEntries = entries.filter(([, config]) => !config.disabled);
    this.serverConfigs = new Map(entries);
    this.directTools = options.directTools ?? false;
    const maxConcurrency = options.maxConcurrency ?? 20;
    this.callAdmission = new CallAdmissionController(maxConcurrency);
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.connectTimeoutMs = connectTimeoutMs;
    this.protocolProbeTimeoutMs = options.protocolProbeTimeoutMs;
    this.reconnectPolicy = this.normalizeReconnectPolicy(options.reconnectPolicy);
    this.sessionCwdIdleTtlMs =
      (options.sessionCwdIdleTtlSeconds ?? DEFAULT_SESSION_CWD_IDLE_TTL_SECONDS) * 1000;
    this.maxScopedClients = options.maxScopedClients ?? DEFAULT_MAX_SCOPED_CLIENTS;
    this.maxScopedClientsPerServer =
      options.maxScopedClientsPerServer ?? DEFAULT_MAX_SCOPED_CLIENTS_PER_SERVER;
    this.fileReferenceRoots = await Promise.all(
      (options.fileReferenceRoots ?? []).map(async (root) =>
        realpath(resolvePath(root))
      )
    );
    const strictStartup = options.strictStartup ?? false;
    this.failedConnections = [];

    const startTimes = new Map<string, number>();
    for (const [name, config] of entries) {
      if (config.disabled) {
        this.serverInfoMap.set(name, {
          transport: this.resolvedTransportFor(config),
          state: "disabled",
          connectDurationMs: 0,
          totalTools: 0,
          exposedTools: 0,
          ...(config.tools ? { toolFilter: config.tools } : {}),
          ...(config.maxConcurrency ? { maxConcurrency: config.maxConcurrency } : {}),
          toolSuiteGeneration: this.toolSuiteGeneration,
        });
        continue;
      }
      this.serverInfoMap.set(name, {
        transport: this.resolvedTransportFor(config),
        state: "starting",
        connectDurationMs: 0,
        totalTools: 0,
        exposedTools: 0,
        ...(config.tools ? { toolFilter: config.tools } : {}),
        ...(config.maxConcurrency ? { maxConcurrency: config.maxConcurrency } : {}),
        toolSuiteGeneration: this.toolSuiteGeneration,
      });
    }
    const results = await mapBounded(activeEntries, maxConcurrency, async ([name, config]) => {
      startTimes.set(name, performance.now());
      try {
        return {
          status: "fulfilled" as const,
          value: await this.connectOne(name, config, connectTimeoutMs),
        };
      } catch (error) {
        return {
          status: "rejected" as const,
          reason: {
            name,
            config,
            error: errorMessage(error),
          } satisfies UpstreamConnectionFailure,
        };
      }
    });

    const connected = results
      .filter((result): result is { status: "fulfilled"; value: ConnectedServer } =>
        result.status === "fulfilled"
      )
      .map((result) => result.value);
    this.failedConnections = results
      .filter((result): result is { status: "rejected"; reason: UpstreamConnectionFailure } =>
        result.status === "rejected"
      )
      .map((result) => result.reason);

    if (strictStartup && this.failedConnections.length > 0) {
      await Promise.all(
        connected.map(({ client, transport }) => this.closeQuietly(client, transport))
      );
      const summary = this.failedConnections
        .map((failure) => `${failure.name}: ${failure.error}`)
        .join("; ");
      throw new Error(`downstream startup failed: ${summary}`);
    }

    const connections: UpstreamConnection[] = [];

    for (const connectedServer of connected) {
      const {
        name,
        config,
        allTools,
        tools,
        connectDurationMs,
        resolvedTransport,
        protocolEra,
        protocolVersion,
      } = connectedServer;
      this.installConnectedServer(connectedServer);
      connections.push({ name, config, tools });

      const filtered = config.tools ? ` (filtered from ${allTools.length})` : "";
      const transportLabel = isHttpServerConfig(config) ? ` [${resolvedTransport}]` : "";
      const protocolLabel = protocolEra
        ? ` [${protocolEra}${protocolVersion ? ` ${protocolVersion}` : ""}]`
        : "";
      process.stderr.write(
        `[callmux] Connected to "${name}"${transportLabel}${protocolLabel}: ${tools.length} tools${filtered} (${connectDurationMs}ms)\n`
      );
    }

    for (const failure of this.failedConnections) {
      const failDuration = Math.round(performance.now() - (startTimes.get(failure.name) ?? 0));
      const failedTransport: "stdio" | "streamable-http" | "sse" = isHttpServerConfig(failure.config)
        ? (failure.config.transport ?? "streamable-http")
        : "stdio";
      this.serverInfoMap.set(failure.name, {
        transport: failedTransport,
        state: "failed",
        connectDurationMs: failDuration,
        totalTools: 0,
        exposedTools: 0,
        ...(failure.config.tools ? { toolFilter: failure.config.tools } : {}),
        error: failure.error,
        lastError: failure.error,
        lastFailureAt: new Date().toISOString(),
        consecutiveFailures: 1,
        reconnectAttempts: 0,
        toolSuiteGeneration: this.toolSuiteGeneration,
      });
      process.stderr.write(
        `[callmux] Warning: failed to connect "${failure.name}": ${failure.error} (${failDuration}ms)\n`
      );
      this.scheduleReconnect(failure.name);
    }

    return connections;
  }

  getTools(): Array<{ qualifiedName: string; server: string; tool: Tool }> {
    return Array.from(this.toolMap.entries()).map(([qualifiedName, { server, tool }]) => ({
      qualifiedName,
      server,
      tool,
    }));
  }

  private toolNotFound(toolName: string): CallToolResult {
    const removed = this.removedToolErrorFor(toolName);
    if (removed) return removed;
    return errorResult("tool_not_found", `tool "${toolName}" not found`, {
      tool: toolName,
    });
  }

  private removedToolErrorFor(toolName: string, serverHint?: string): CallToolResult | undefined {
    const candidates = serverHint
      ? [`${serverHint}__${toolName.startsWith(`${serverHint}__`) ? toolName.slice(serverHint.length + 2) : toolName}`]
      : toolName.includes("__")
        ? [toolName]
        : Array.from(this.removedTools.keys()).filter((key) => key.endsWith(`__${toolName}`));
    if (candidates.length !== 1) return undefined;
    const removed = this.removedTools.get(candidates[0]);
    if (!removed) return undefined;
    return errorResult(
      "tool_removed_after_reconnect",
      `tool "${removed.tool}" was removed from server "${removed.server}" after reconnect`,
      {
        server: removed.server,
        tool: removed.tool,
        lastSeenAt: removed.lastSeenAt,
        removedAt: removed.removedAt,
        currentTools: removed.alternatives,
      }
    );
  }

  private resolutionError(
    message: string,
    details?: Record<string, unknown>
  ): CallToolResult {
    return errorResult("tool_resolution_failed", message, details);
  }

  private getKnownServerNames(): string[] {
    return Array.from(
      new Set([
        ...Array.from(this.clients.keys()),
        ...Array.from(this.serverConfigs.keys()),
        ...this.failedConnections.map((failure) => failure.name),
      ])
    ).sort();
  }

  private splitKnownQualifiedToolName(
    toolName: string
  ): { server: string; actualName: string } | undefined {
    // Match against both real server keys and configured prefix aliases so a
    // client can address a tool by either its emitted (aliased) name or its
    // original server-name-qualified form. Longest prefix wins.
    const candidates: Array<{ prefix: string; server: string }> = [];
    for (const server of this.getKnownServerNames()) {
      candidates.push({ prefix: `${server}__`, server });
      const alias = this.serverConfigs.get(server)?.prefix;
      if (alias !== undefined && alias.length > 0 && alias !== server) {
        candidates.push({ prefix: `${alias}__`, server });
      }
    }
    candidates.sort((a, b) => b.prefix.length - a.prefix.length);
    for (const { prefix, server } of candidates) {
      if (toolName.startsWith(prefix)) {
        return { server, actualName: toolName.slice(prefix.length) };
      }
    }
    return undefined;
  }

  private indexUnqualifiedTool(server: string, tool: Tool): void {
    const existing = this.unqualifiedToolMap.get(tool.name);
    if (existing === undefined) {
      this.unqualifiedToolMap.set(tool.name, { server, tool });
      return;
    }

    if (existing === null) return;
    if (existing.server !== server) {
      this.unqualifiedToolMap.set(tool.name, null);
    }
  }

  /**
   * Detect a reference that arrived as a JSON-encoded string rather than an
   * object. MCP clients coerce object values onto string-typed fields (e.g. an
   * issue `body`) by JSON-stringifying them, so `{ "$file": "..." }` reaches us
   * as the string `'{"$file":"..."}'`. Returns the parsed lone-ref object so it
   * can be resolved normally, or undefined for ordinary strings.
   */
  private parseStringifiedFileRef(value: string): Record<string, unknown> | undefined {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
    if (!Object.keys(FILE_REF_ALLOWED_KEYS).some((key) => trimmed.includes(`"${key}"`))) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return undefined; // not valid JSON — an ordinary string that contains braces
    }
    if (!isPlainObject(parsed)) return undefined;
    const keys = Object.keys(parsed);
    const refKey = Object.keys(FILE_REF_ALLOWED_KEYS).find((key) => key in parsed);
    if (!refKey) return undefined;
    return keys.every((key) => FILE_REF_ALLOWED_KEYS[refKey].has(key)) ? parsed : undefined;
  }

  private fileReferenceMaxBytes(
    value: Record<string, unknown>,
    refKey: "$file" | "$jsonFile" | "$yamlFile",
    path: string
  ): number {
    const allowedKeys = new Set([refKey, "maxBytes"]);
    const unexpectedKeys = Object.keys(value).filter((key) => !allowedKeys.has(key));
    if (unexpectedKeys.length > 0) {
      throw new Error(
        `invalid ${refKey} reference at ${path}: unexpected keys [${unexpectedKeys.join(", ")}]`
      );
    }
    if (typeof value[refKey] !== "string" || value[refKey].trim().length === 0) {
      throw new Error(
        `invalid ${refKey} reference at ${path}: "${refKey}" must be a non-empty string`
      );
    }
    const requested = value.maxBytes;
    if (
      requested !== undefined &&
      (
        typeof requested !== "number" ||
        !Number.isInteger(requested) ||
        requested <= 0 ||
        requested > HARD_FILE_REF_MAX_BYTES
      )
    ) {
      throw new Error(
        `invalid ${refKey} reference at ${path}: "maxBytes" must be a positive integer <= ${HARD_FILE_REF_MAX_BYTES}`
      );
    }
    return requested ?? DEFAULT_FILE_REF_MAX_BYTES;
  }

  private resolveInlineTextReference(value: Record<string, unknown>, path: string): string {
    const unexpectedKeys = Object.keys(value).filter((key) => key !== "$text");
    if (unexpectedKeys.length > 0) {
      throw new Error(
        `invalid $text reference at ${path}: unexpected keys [${unexpectedKeys.join(", ")}]`
      );
    }
    const textSpec = value.$text;
    if (typeof textSpec === "string") return textSpec;
    if (!isPlainObject(textSpec)) {
      throw new Error(
        `invalid $text reference at ${path}: "$text" must be a string or { lines, join? } object`
      );
    }
    const unexpectedTextSpecKeys = Object.keys(textSpec).filter(
      (key) => key !== "lines" && key !== "join"
    );
    if (unexpectedTextSpecKeys.length > 0) {
      throw new Error(
        `invalid $text reference at ${path}: unexpected $text keys [${unexpectedTextSpecKeys.join(", ")}]`
      );
    }
    if (!Array.isArray(textSpec.lines)) {
      throw new Error(
        `invalid $text reference at ${path}: "$text.lines" must be an array of strings`
      );
    }
    if (!textSpec.lines.every((line) => typeof line === "string")) {
      throw new Error(
        `invalid $text reference at ${path}: "$text.lines" must contain only strings`
      );
    }
    const join = textSpec.join ?? "\n";
    if (typeof join !== "string") {
      throw new Error(
        `invalid $text reference at ${path}: "$text.join" must be a string`
      );
    }
    return textSpec.lines.join(join);
  }

  private pathIsWithinRoot(candidate: string, root: string): boolean {
    const rel = relative(root, candidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }

  private async canonicalFileReferencePath(
    filePath: string,
    path: string,
    listenerOrigin: boolean,
    signal?: AbortSignal
  ): Promise<string> {
    signal?.throwIfAborted();
    if (listenerOrigin && this.fileReferenceRoots.length === 0) {
      throw new Error(
        `file reference at ${path} is disabled for listener calls; configure fileReferenceRoots`
      );
    }
    const canonical = await realpath(resolvePath(filePath));
    signal?.throwIfAborted();
    if (
      this.fileReferenceRoots.length > 0 &&
      !this.fileReferenceRoots.some((root) => this.pathIsWithinRoot(canonical, root))
    ) {
      throw new Error(
        `file reference at ${path} resolves outside configured fileReferenceRoots: ${filePath}`
      );
    }
    return canonical;
  }

  private async readFileReferenceBounded(
    filePath: string,
    maxBytes: number,
    path: string,
    listenerOrigin: boolean,
    signal?: AbortSignal,
    canonicalPath?: string
  ): Promise<Buffer> {
    const canonical = canonicalPath ?? await this.canonicalFileReferencePath(
      filePath,
      path,
      listenerOrigin,
      signal
    );
    return this.readOpenedRegularFileBounded(
      canonical,
      maxBytes,
      `file reference at ${path}`,
      filePath,
      signal
    );
  }

  private async readOpenedRegularFileBounded(
    canonicalPath: string,
    maxBytes: number,
    label: string,
    displayPath: string,
    signal?: AbortSignal
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    // O_NONBLOCK keeps opening a FIFO/device from stalling before fstat can
    // reject it. It has no effect on ordinary regular-file reads.
    const handle = await open(
      canonicalPath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK
    );
    try {
      signal?.throwIfAborted();
      const stats = await handle.stat();
      signal?.throwIfAborted();
      if (!stats.isFile()) {
        throw new Error(`${label} must resolve to a regular file: ${displayPath}`);
      }
      if (stats.size > maxBytes) {
        throw new Error(
          `${label} exceeds maxBytes (${stats.size} > ${maxBytes}): ${displayPath}`
        );
      }
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let total = 0;
      while (total < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          buffer,
          total,
          Math.min(FILE_REF_READ_CHUNK_BYTES, buffer.length - total),
          null
        );
        signal?.throwIfAborted();
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > maxBytes) {
        throw new Error(`${label} exceeds maxBytes after read: ${displayPath}`);
      }
      return Buffer.from(buffer.subarray(0, total));
    } finally {
      await handle.close();
    }
  }

  private async runBoundedFileWork<T>(
    items: readonly T[],
    signal: AbortSignal | undefined,
    work: (item: T, index: number) => Promise<void>
  ): Promise<void> {
    let nextIndex = 0;
    let firstError: unknown;
    const workers = Array.from(
      {
        length: Math.min(MAX_FILE_REF_READ_CONCURRENCY, items.length),
      },
      async () => {
        while (firstError === undefined && nextIndex < items.length) {
          const index = nextIndex++;
          try {
            signal?.throwIfAborted();
            await work(items[index], index);
          } catch (error) {
            firstError ??= error;
          }
        }
      }
    );
    await Promise.all(workers);
    signal?.throwIfAborted();
    if (firstError !== undefined) throw firstError;
  }

  private async runFileReferenceTasks(
    state: FileReferenceResolutionState
  ): Promise<void> {
    state.signal?.throwIfAborted();
    if (state.fileTasks.length === 0) return;

    // Count every syntactic reference against the per-call count and expanded-
    // byte budgets, but canonicalize and read each underlying file only once.
    // Aliases (including symlinks) therefore cannot multiply filesystem I/O,
    // while repeated argument expansion cannot bypass the existing budgets.
    // Each reference also keeps its own maxBytes and parser semantics.
    const canonicalByInput = new Map<string, Promise<string>>();
    const canonicalPaths = new Array<string>(state.fileTasks.length);
    await this.runBoundedFileWork(
      state.fileTasks,
      state.signal,
      async (task, index) => {
        let pending = canonicalByInput.get(task.filePath);
        if (!pending) {
          pending = this.canonicalFileReferencePath(
            task.filePath,
            task.path,
            state.listenerOrigin,
            state.signal
          );
          canonicalByInput.set(task.filePath, pending);
        }
        canonicalPaths[index] = await pending;
      }
    );

    const grouped = new Map<string, FileReferenceTask[]>();
    for (let index = 0; index < state.fileTasks.length; index++) {
      const canonical = canonicalPaths[index];
      const tasks = grouped.get(canonical);
      if (tasks) tasks.push(state.fileTasks[index]);
      else grouped.set(canonical, [state.fileTasks[index]]);
    }

    await this.runBoundedFileWork(
      Array.from(grouped.entries()),
      state.signal,
      async ([canonical, tasks]) => {
        // A failure at any duplicate rejects the whole call, so use the
        // strictest bound. This preserves per-reference maxBytes semantics and
        // avoids reading data that a stricter alias already makes invalid.
        const representative = tasks.reduce((strictest, task) =>
          task.maxBytes < strictest.maxBytes ? task : strictest
        );
        const bytes = await this.readFileReferenceBounded(
          representative.filePath,
          representative.maxBytes,
          representative.path,
          state.listenerOrigin,
          state.signal,
          canonical
        );
        state.signal?.throwIfAborted();

        // Keep this defensive check for files changed during the open/read
        // window; the strictest shared read normally guarantees every bound.
        for (const task of tasks) {
          if (bytes.length > task.maxBytes) {
            throw new Error(
              `file reference at ${task.path} exceeds maxBytes ` +
              `(${bytes.length} > ${task.maxBytes}): ${task.filePath}`
            );
          }
        }

        // Aggregate bytes bound materialized arguments. Repeated references
        // therefore count repeatedly even though their filesystem read is
        // deduplicated, preventing a small unique input set from expanding to
        // an unexpectedly large downstream request.
        state.totalBytes += bytes.length * tasks.length;
        if (state.totalBytes > MAX_FILE_REF_TOTAL_BYTES_PER_CALL) {
          throw new Error(
            `file reference bytes exceed per-call limit (${MAX_FILE_REF_TOTAL_BYTES_PER_CALL})`
          );
        }

        const content = bytes.toString("utf8");
        for (const task of tasks) {
          state.signal?.throwIfAborted();
          if (task.refKey === "$file") {
            task.assign(content);
            continue;
          }
          try {
            task.assign(
              task.refKey === "$jsonFile"
                ? JSON.parse(content) as unknown
                : parseYaml(content) as unknown
            );
          } catch (error) {
            throw new Error(
              `failed to parse ${task.refKey} at ${task.path} (${task.filePath}): ` +
              errorMessage(error)
            );
          }
        }
      }
    );
  }

  private async resolveFileReferences(
    value: unknown,
    path: string,
    state: FileReferenceResolutionState
  ): Promise<unknown> {
    const root: { value?: unknown } = {};
    type WorkItem = {
      value: unknown;
      path: string;
      assign: (resolved: unknown) => void;
      opaque?: boolean;
    };
    const work: WorkItem[] = [{
      value,
      path,
      assign: (resolved) => { root.value = resolved; },
    }];

    while (work.length > 0) {
      state.signal?.throwIfAborted();
      const item = work.pop()!;
      if (item.opaque) {
        item.assign(item.value);
        continue;
      }

      let current = item.value;
      if (typeof current === "string") {
        current = this.parseStringifiedFileRef(current) ?? current;
      }
      if (typeof current === "string" || !current || typeof current !== "object") {
        item.assign(current);
        continue;
      }

      if (Array.isArray(current)) {
        const output = new Array<unknown>(current.length);
        item.assign(output);
        for (let index = current.length - 1; index >= 0; index--) {
          work.push({
            value: current[index],
            path: `${item.path}[${index}]`,
            assign: (resolved) => { output[index] = resolved; },
          });
        }
        continue;
      }

      if (!isPlainObject(current)) {
        item.assign(current);
        continue;
      }

      const refKey = ("$file" in current
        ? "$file"
        : "$jsonFile" in current
          ? "$jsonFile"
          : "$yamlFile" in current
            ? "$yamlFile"
            : undefined) as "$file" | "$jsonFile" | "$yamlFile" | undefined;
      if (refKey) {
        const maxBytes = this.fileReferenceMaxBytes(current, refKey, item.path);
        state.referenceCount += 1;
        if (state.referenceCount > MAX_FILE_REFS_PER_CALL) {
          throw new Error(
            `file reference count exceeds per-call limit (${MAX_FILE_REFS_PER_CALL})`
          );
        }
        const filePath = current[refKey] as string;
        state.fileTasks.push({
          filePath,
          maxBytes,
          path: item.path,
          refKey,
          assign: item.assign,
        });
        continue;
      }

      if ("$text" in current) {
        item.assign(this.resolveInlineTextReference(current, item.path));
        continue;
      }

      const output: Record<string, unknown> = {};
      item.assign(output);
      const entries = Object.entries(current);
      for (let index = entries.length - 1; index >= 0; index--) {
        const [key, nested] = entries[index];
        work.push({
          value: nested,
          path: `${item.path}.${key}`,
          opaque: item.path === "arguments" && state.opaqueArgumentKeys?.has(key),
          assign: (resolved) => {
            Object.defineProperty(output, key, {
              value: resolved,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          },
        });
      }
    }

    await this.runFileReferenceTasks(state);
    return root.value;
  }

  async resolveToolArguments(
    args?: Record<string, unknown>,
    opaqueArgumentKeys?: ReadonlySet<string>,
    context?: ToolCallContext
  ): Promise<Record<string, unknown> | undefined> {
    if (!args) return args;
    // Top-level argument keys listed in opaqueArgumentKeys carry values from an
    // UNTRUSTED source (a pipeline step's inputMapping, derived from a previous
    // step's output). Pass those through verbatim — never scan them for
    // $file/$jsonFile/$text references — so attacker-shaped output like
    // {"$file": "/etc/passwd"} can't make callmux read a local file and forward
    // it downstream. File references are a convenience for caller-authored
    // argument literals only. Everything else resolves as usual; opaque values
    // still go on to schema coercion like any other literal.
    const state: FileReferenceResolutionState = {
      listenerOrigin: context?.transport === "cli" || context?.transport === "mcp",
      ...(context?.signal ? { signal: context.signal } : {}),
      ...(opaqueArgumentKeys && opaqueArgumentKeys.size > 0 ? { opaqueArgumentKeys } : {}),
      fileTasks: [],
      referenceCount: 0,
      totalBytes: 0,
    };
    return await this.resolveFileReferences(args, "arguments", state) as Record<string, unknown>;
  }

  private resolvedTool(server: string, actualName: string): Tool | undefined {
    const qualified = `${server}__${actualName}`;
    const entry = this.toolMap.get(qualified);
    if (entry?.server === server && entry.tool.name === actualName) {
      return entry.tool;
    }

    return this.toolsByServer.get(server)?.find((tool) => tool.name === actualName);
  }

  /** Downstream definition of the tool a name/server hint routes to, if known. */
  getToolDefinition(toolName: string, serverHint?: string): Tool | undefined {
    const resolved = this.resolveServer(toolName, serverHint);
    if (!resolved || "error" in resolved) return undefined;
    return this.resolvedTool(resolved.server, resolved.actualName);
  }

  async prepareToolCall(
    toolName: string,
    args?: Record<string, unknown>,
    serverHint?: string,
    options?: PrepareToolCallOptions
  ): Promise<PreparedToolCall | { error: CallToolResult }> {
    const resolved = this.resolveServer(toolName, serverHint);
    if (!resolved) {
      return { error: this.toolNotFound(toolName) };
    }
    if ("error" in resolved) {
      return resolved;
    }

    try {
      const tool = this.resolvedTool(resolved.server, resolved.actualName);
      let inputArguments = args;
      const clientCoercions: string[] = [];
      if (options?.modelClientCoercion && args && tool?.inputSchema) {
        inputArguments = simulateClientStringCoercion(
          args,
          tool.inputSchema,
          "arguments",
          clientCoercions
        ) as Record<string, unknown>;
      }
      const resolvedArguments = await this.resolveToolArguments(
        inputArguments,
        options?.opaqueArgumentKeys,
        options?.context
      );
      const normalizedArguments = tool?.inputSchema
        ? normalizeToolArgumentsForSchema(resolvedArguments, tool.inputSchema)
        : resolvedArguments;
      const coercedArguments = normalizedArguments && tool?.inputSchema
        ? coerceValueForSchema(normalizedArguments, tool.inputSchema) as Record<string, unknown>
        : normalizedArguments;
      return {
        toolName,
        server: resolved.server,
        actualName: resolved.actualName,
        ...(coercedArguments ? { resolvedArguments: coercedArguments } : {}),
        ...(tool?.annotations ? { annotations: tool.annotations } : {}),
        ...(clientCoercions.length > 0 ? { clientCoercions } : {}),
      };
    } catch (error) {
      if (options?.context?.signal?.aborted || isAbortError(error)) {
        return {
          error: errorResult(
            "tool_call_aborted",
            "tool call was aborted during argument preparation",
            {
              tool: toolName,
              ...(serverHint ? { server: serverHint } : {}),
              retryable: false,
              safeToRetry: true,
              executionState: "not_started",
            }
          ),
        };
      }
      return {
        error: errorResult("argument_resolution_failed", errorMessage(error), {
          tool: toolName,
          ...(serverHint ? { server: serverHint } : {}),
        }),
      };
    }
  }

  resolveServer(
    toolName: string,
    serverHint?: string
  ): { actualName: string; server: string } | { error: CallToolResult } | null {
    if (serverHint) {
      const config = this.serverConfigs.get(serverHint);
      const knownClient = this.clients.has(serverHint);
      if (!config && !knownClient) {
        const availableServers = this.getKnownServerNames();
        const namespaceText = this.instanceIdentity.namespace
          ? ` (namespace: ${this.instanceIdentity.namespace})`
          : "";
        const wrappedText =
          availableServers.length > 0
            ? ` This instance wraps: [${availableServers.join(", ")}].`
            : " This instance has no connected or known downstream servers.";
        return {
          error: this.resolutionError(
            `server "${serverHint}" not found in this callmux instance${namespaceText}.${wrappedText}`,
            {
              server: serverHint,
              availableServers,
              ...(this.instanceIdentity.namespace
                ? { namespace: this.instanceIdentity.namespace }
                : {}),
              instanceId: this.instanceIdentity.instanceId,
            }
          ),
        };
      }

      const exposedTools = this.exposedToolsByServer.get(serverHint);
      const qualifiedPrefix = `${serverHint}__`;
      // The public name may carry the server's configured prefix alias (e.g.
      // "gh__issue_read") rather than the real server prefix ("github__"), so
      // strip whichever one matches before checking the exposed-tool set.
      const aliasPrefix = (() => {
        const alias = config?.prefix;
        return alias !== undefined && alias.length > 0 && alias !== serverHint
          ? `${alias}__`
          : undefined;
      })();
      const actualName = toolName.startsWith(qualifiedPrefix)
        ? toolName.slice(qualifiedPrefix.length)
        : aliasPrefix && toolName.startsWith(aliasPrefix)
          ? toolName.slice(aliasPrefix.length)
          : toolName;

      const removed = this.removedToolErrorFor(actualName, serverHint);
      if (removed) return { error: removed };

      const configuredTools = config?.tools ? new Set(config.tools) : undefined;
      if (!exposedTools && configuredTools && !configuredTools.has(actualName)) {
        return {
          error: this.resolutionError(
            `tool "${actualName}" is not exposed on server "${serverHint}"`
          ),
        };
      }

      if (!exposedTools?.has(actualName)) {
        if (!this.clients.has(serverHint)) {
          return { actualName, server: serverHint };
        }
        return {
          error: this.resolutionError(
            `tool "${actualName}" is not exposed on server "${serverHint}"`
          ),
        };
      }

      return { actualName, server: serverHint };
    }

    const entry = this.toolMap.get(toolName);
    if (entry) {
      return { actualName: entry.tool.name, server: entry.server };
    }

    const knownQualified = this.splitKnownQualifiedToolName(toolName);
    if (knownQualified) {
      return this.resolveServer(knownQualified.actualName, knownQualified.server);
    }

    const unqualified = this.unqualifiedToolMap.get(toolName);
    if (unqualified === undefined) {
      // Legacy fallback for harnesses that mutate toolMap directly in tests or integrations.
      const matches = Array.from(this.toolMap.values()).filter(
        ({ tool }) => tool.name === toolName
      );

      if (matches.length === 1) {
        const match = matches[0];
        return { actualName: match.tool.name, server: match.server };
      }

      if (matches.length > 1) {
        return {
          error: this.resolutionError(
            `tool "${toolName}" is ambiguous across multiple servers; specify "server" or use a qualified tool name`
          ),
        };
      }
      return null;
    }

    if (unqualified && unqualified !== null) {
      return { actualName: unqualified.tool.name, server: unqualified.server };
    }

    if (unqualified === null) {
      return {
        error: this.resolutionError(
          `tool "${toolName}" is ambiguous across multiple servers; specify "server" or use a qualified tool name`
        ),
      };
    }

    const removed = this.removedToolErrorFor(toolName);
    if (removed) return { error: removed };
    return null;
  }

  async callTool(
    toolName: string,
    args?: Record<string, unknown>,
    serverHint?: string,
    context?: ToolCallContext
  ): Promise<CallToolResult> {
    const prepared = await this.prepareToolCall(
      toolName,
      args,
      serverHint,
      context ? { context } : undefined
    );
    if ("error" in prepared) return prepared.error;
    return this.callPrepared(prepared, context, serverHint);
  }

  /**
   * Invoke a call whose arguments and server have already been resolved by
   * prepareToolCall(). Lets meta-tool handlers — which prepare once for cache
   * keying — skip a redundant second resolution on the hot path.
   */
  async callPrepared(
    prepared: PreparedToolCall,
    context?: ToolCallContext,
    serverHint?: string
  ): Promise<CallToolResult> {
    const toolName = prepared.toolName;
    // A session-cwd server with no resolvable cwd would otherwise route to the
    // global client, which inherits callmux's own cwd ($HOME for a daemon) and
    // silently resolves relative paths against the wrong directory. Surface it
    // instead of swallowing it — unless the call already carries its own
    // absolute cwd arg, in which case there's no hazard. See issue #33.
    if (
      this.serverUsesSessionCwd(prepared.server) &&
      !context?.cwd &&
      !this.callCarriesExplicitCwd(prepared.resolvedArguments)
    ) {
      const enforced = this.serverRequiresSessionCwd(prepared.server);
      this.noteUnresolvedSessionCwd(prepared.server, context, enforced);
      if (enforced) {
        return errorResult(
          "session_cwd_unresolved",
          `callmux could not resolve this session's working directory for server ` +
            `"${prepared.server}", so relative paths would resolve against ` +
            `${this.globalCwdFor(prepared.server)} (callmux's own cwd), not your project.`,
          {
            tool: toolName,
            ...(serverHint ? { server: serverHint } : {}),
            retryable: false,
            callmuxCwd: this.globalCwdFor(prepared.server),
            hint: SESSION_CWD_UNRESOLVED_HINT,
          }
        );
      }
    }
    const forwardedScope = this.forwardedHeaderScope(prepared.server, context);
    const scopedKey = forwardedScope
      ? this.sessionClientKey(prepared.server, forwardedScope)
      : this.shouldUseSessionCwd(prepared.server, context)
        ? this.sessionClientKey(prepared.server, `cwd:${context.cwd}`)
        : undefined;
    let callClient: Client | undefined;
    const acquiredScopedLeases: ScopedClientLease[] = [];
    let releaseAdmission: (() => void) | undefined;

    try {
      releaseAdmission = await this.callAdmission.acquire(
        prepared.server,
        this.serverConfigs.get(prepared.server)?.maxConcurrency ?? Number.MAX_SAFE_INTEGER,
        context?.signal
      );
    } catch (error) {
      if (error instanceof ToolCallWaitAbortedError) {
        return errorResult("tool_call_aborted", error.message, {
          tool: toolName,
          ...(serverHint ? { server: serverHint } : {}),
          retryable: false,
          safeToRetry: true,
          executionState: "not_started",
        });
      }
      return errorResult("downstream_unavailable", errorMessage(error), {
        tool: toolName,
        ...(serverHint ? { server: serverHint } : {}),
        retryable: true,
        executionState: "not_started",
      });
    }

    try {
      const invoke = async (forceReconnect = false): Promise<CallToolResult> => {
        const selection = await this.clientForCall(
          prepared.server,
          prepared.actualName,
          forceReconnect ? { ...context, forceReconnect: true } : context
        );
        if (selection && "error" in selection) return selection.error;
        if (!selection) {
          return this.toolNotFound(toolName);
        }
        callClient = selection.client;
        if (selection.scopedLease) acquiredScopedLeases.push(selection.scopedLease);
        const timeoutMs = this.effectiveCallTimeoutMs(prepared.server, context);
        const result = await withTimeout(
          callClientTool(
            selection.client,
            {
              name: prepared.actualName,
              arguments: prepared.resolvedArguments,
            },
            timeoutMs > 0 || context?.signal
              ? {
                  ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
                  ...(context?.signal ? { signal: context.signal } : {}),
                }
              : undefined
          ),
          timeoutMs,
          `"${prepared.server}" tool "${prepared.actualName}" call`
        );
        return result;
      };

      const result = await invoke();
      return result;
    } catch (error) {
      if (error instanceof ToolCallWaitAbortedError) {
        return errorResult("tool_call_aborted", error.message, {
          tool: toolName,
          ...(serverHint ? { server: serverHint } : {}),
          retryable: false,
          safeToRetry: true,
          executionState: "not_started",
        });
      }
      if (context?.signal?.aborted || isAbortError(error)) {
        return errorResult("tool_call_aborted", "downstream tool call was aborted", {
          tool: toolName,
          ...(serverHint ? { server: serverHint } : {}),
          retryable: false,
          safeToRetry: false,
          executionState: "unknown",
        });
      }
      if (error instanceof ScopedClientCapacityError) {
        return errorResult("scoped_client_capacity", error.message, {
          tool: toolName,
          ...(serverHint ? { server: serverHint } : {}),
          retryable: true,
          safeToRetry: true,
          executionState: "not_started",
        });
      }
      const normalized = normalizeToolCallFailure(error);
      const initialExecutionState = executionStateForFailure(normalized.category);
      let retryAttempted = false;
      // A session rejection happens before the tool runs downstream, so retrying
      // it once is safe even for a mutating call that the read-only gate
      // (retryOnReconnect) would otherwise refuse to retry. See #55.
      const retrySafe = Boolean(
        context?.retryOnReconnect ||
        annotationsAllowReplay(prepared.annotations) ||
        isPreExecutionFailure(normalized.category)
      );
      if (normalized.retryable) {
        this.retireFailedCallClient(
          prepared.server,
          callClient,
          normalized.category,
          normalized.message,
          scopedKey
        );
        if (retrySafe) {
          let reconnected: boolean;
          try {
            reconnected = scopedKey
              ? true
              : await this.reconnectServer(
                  prepared.server,
                  "call",
                  context?.signal
                );
          } catch (reconnectError) {
            if (
              reconnectError instanceof ToolCallWaitAbortedError ||
              context?.signal?.aborted ||
              isAbortError(reconnectError)
            ) {
              return errorResult("tool_call_aborted", "tool call was aborted during reconnect", {
                tool: toolName,
                ...(serverHint ? { server: serverHint } : {}),
                retryable: false,
                safeToRetry: initialExecutionState === "not_started",
                executionState: initialExecutionState,
              });
            }
            throw reconnectError;
          }
          if (reconnected) {
            retryAttempted = true;
            try {
              return await (async () => {
                const selection = await this.clientForCall(
                  prepared.server,
                  prepared.actualName,
                  { ...context, forceReconnect: true }
                );
                if (selection && "error" in selection) return selection.error;
                if (!selection) return this.toolNotFound(toolName);
                callClient = selection.client;
                if (selection.scopedLease) acquiredScopedLeases.push(selection.scopedLease);
                const timeoutMs = this.effectiveCallTimeoutMs(prepared.server, context);
                const result = await withTimeout(
                  callClientTool(
                    selection.client,
                    {
                      name: prepared.actualName,
                      arguments: prepared.resolvedArguments,
                    },
                    timeoutMs > 0 || context?.signal
                      ? {
                          ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
                          ...(context?.signal ? { signal: context.signal } : {}),
                        }
                      : undefined
                  ),
                  timeoutMs,
                  `"${prepared.server}" tool "${prepared.actualName}" retry call`
                );
                return result;
              })();
            } catch (retryError) {
              if (
                retryError instanceof ToolCallWaitAbortedError ||
                context?.signal?.aborted ||
                isAbortError(retryError)
              ) {
                return errorResult("tool_call_aborted", "downstream retry was aborted", {
                  tool: toolName,
                  ...(serverHint ? { server: serverHint } : {}),
                  retryable: false,
                  safeToRetry: false,
                  executionState: "unknown",
                  retryAttempted: true,
                });
              }
              const retryNormalized = normalizeToolCallFailure(retryError);
              const retrySafeForCaller = Boolean(
                context?.retryOnReconnect ||
                annotationsAllowReplay(prepared.annotations) ||
                isPreExecutionFailure(retryNormalized.category)
              );
              if (retryNormalized.retryable) {
                this.retireFailedCallClient(
                  prepared.server,
                  callClient,
                  retryNormalized.category,
                  retryNormalized.message,
                  scopedKey
                );
              }
              return errorResult("tool_call_failed", retryNormalized.message, {
                tool: toolName,
                ...(serverHint ? { server: serverHint } : {}),
                category: retryNormalized.category,
                rootCause: retryNormalized.rootCause,
                retryable: retryNormalized.retryable,
                safeToRetry: retrySafeForCaller,
                executionState: combineExecutionStates(
                  initialExecutionState,
                  executionStateForFailure(retryNormalized.category)
                ),
                retryAttempted: true,
                ...(retryNormalized.category === "session"
                  ? { hint: SESSION_REAUTH_HINT }
                  : {}),
              });
            }
          }
        }
      }
      return errorResult("tool_call_failed", normalized.message, {
        tool: toolName,
        ...(serverHint ? { server: serverHint } : {}),
        category: normalized.category,
        rootCause: normalized.rootCause,
        retryable: normalized.retryable,
        safeToRetry: retrySafe,
        executionState: initialExecutionState,
        ...(retryAttempted ? { retryAttempted: true } : {}),
        ...(normalized.category === "session" ? { hint: SESSION_REAUTH_HINT } : {}),
      });
    } finally {
      for (const lease of acquiredScopedLeases.reverse()) {
        this.releaseScopedClientLease(lease);
      }
      releaseAdmission?.();
    }
  }

  getServerNames(): string[] {
    return Array.from(this.clients.keys());
  }

  getFailedServers(): UpstreamConnectionFailure[] {
    return this.failedConnections.map((failure) => ({ ...failure }));
  }

  getServerInfo(server: string): ServerInfo | undefined {
    return this.serverInfoMap.get(server);
  }

  getToolSuiteStats(): { generation: number; lastChangeAt?: string } {
    return {
      generation: this.toolSuiteGeneration,
      ...(this.lastToolSuiteChangeAt ? { lastChangeAt: this.lastToolSuiteChangeAt } : {}),
    };
  }

  getServerConcurrency(server: string): number | undefined {
    return this.serverConcurrency.get(server);
  }

  getServerTools(server: string): string[] {
    const exposed = this.exposedToolsByServer.get(server);
    return exposed ? Array.from(exposed).sort() : [];
  }

  getToolsWithDescriptions(
    server: string
  ): Array<{ name: string; description?: string }> {
    const exposed = this.exposedToolsByServer.get(server);
    if (!exposed) return [];

    const result: Array<{ name: string; description?: string }> = [];
    for (const [, { server: srv, tool }] of this.toolMap) {
      if (srv === server && exposed.has(tool.name)) {
        result.push({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
        });
      }
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.lifecycleGeneration++;
    this.callAdmission.close();
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    for (const scoped of this.sessionClients.values()) {
      if (scoped.idleTimer) clearTimeout(scoped.idleTimer);
    }
    const closePending = this.closePendingSessionClientConnects();
    await Promise.all([
      ...Array.from(this.clients.entries()).map(([name, client]) =>
        this.closeQuietly(client, this.transports.get(name))
      ),
      ...Array.from(this.sessionClients.values()).map(({ client, transport }) =>
        this.closeQuietly(client, transport)
      ),
      closePending,
    ]);
    this.clients.clear();
    this.transports.clear();
    this.sessionClients.clear();
    this.sessionClientConnects.clear();
    this.reconnects.clear();
    this.reconnectAttempts.clear();
    this.immediateReconnectServers.clear();
    this.connectionGenerations.clear();
    this.serverConfigs.clear();
    this.toolsByServer.clear();
    this.toolMap.clear();
    this.unqualifiedToolMap.clear();
    this.exposedToolsByServer.clear();
    this.removedTools.clear();
    this.serverInfoMap.clear();
    this.serverConcurrency.clear();
    this.priorDiscoveries.clear();
    this.protocolProbeTimeoutMs = undefined;
    this.fileReferenceRoots = [];
    this.failedConnections = [];
    this.closing = false;
  }
}
