import type { Tool } from "./mcp-sdk/types.js";

const OUTPUT_FORMAT_PROPERTY = {
  type: "string",
  enum: ["json", "toon", "auto"],
  description:
    "Optional model-facing text output format. structuredContent remains JSON.",
};

const DETAIL_PROPERTY = {
  type: "string",
  enum: ["full", "brief"],
  description:
    "full (default) inlines every result. brief: counts, failedIndexes, capped failures; every result stays at full.ref, path results.<index>.",
};

/**
 * One batch item: canonical `{arguments: {...}}` or a flat argument object.
 * Flat keys other than cwd/timeoutMs become the tool's arguments; the runtime
 * rejects items that mix `arguments` with other downstream keys.
 */
const BATCH_ITEM_SCHEMA = {
  type: "object",
  description:
    "{arguments:{...}} or flat {...}. Flat cwd/timeoutMs stay callmux overrides (also sent if the tool declares them); wrap to send them only to the tool.",
  properties: {
    arguments: {
      type: "object",
      description: "Arguments for this call",
    },
    timeoutMs: {
      type: "integer",
      minimum: 1,
      description: "Optional timeout in milliseconds for this item.",
    },
    cwd: {
      type: "string",
      description: "Optional absolute cwd override for this item.",
    },
  },
  additionalProperties: true,
} as const;

export const DEFAULT_TOOL_PREFIX = "callmux";
export const MAX_TOOL_PREFIX_LENGTH = 48;

export const META_TOOL_OPERATIONS = [
  "parallel",
  "batch",
  "pipeline",
  "search_tools",
  "get_result",
  "call",
  "dry_run",
  "recipe_run",
  "recipe_dry_run",
  "cache_clear",
  "status",
] as const;

export type MetaToolOperation = (typeof META_TOOL_OPERATIONS)[number] | "describe_tool";

const META_TOOL_OPERATION_SET = new Set<string>(META_TOOL_OPERATIONS);

export const DOWNSTREAM_CAPABLE_META_OPERATIONS = new Set<MetaToolOperation>([
  "call",
  "batch",
  "parallel",
  "pipeline",
  "recipe_run",
]);

const TOOL_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9-]+)*$/;

export function validateToolPrefix(
  value: unknown,
  optionName = "toolPrefix"
): string {
  if (typeof value !== "string") {
    throw new Error(`${optionName} must be a string`);
  }
  if (value.length === 0) {
    throw new Error(`${optionName} must be a non-empty string`);
  }
  if (value.length > MAX_TOOL_PREFIX_LENGTH) {
    throw new Error(
      `${optionName} must be at most ${MAX_TOOL_PREFIX_LENGTH} characters`
    );
  }
  if (value.endsWith("_") || value.includes("__")) {
    throw new Error(`${optionName} must not end with "_" or contain "__"`);
  }
  if (!TOOL_PREFIX_PATTERN.test(value)) {
    throw new Error(
      `${optionName} must start with an ASCII letter or digit and contain only ASCII letters, digits, underscores, and hyphens`
    );
  }
  return value;
}

export function normalizeToolPrefix(prefix?: string): string {
  return prefix === undefined
    ? DEFAULT_TOOL_PREFIX
    : validateToolPrefix(prefix, "toolPrefix");
}

export function metaToolName(
  operation: MetaToolOperation,
  prefix?: string
): string {
  return `${prefix ?? DEFAULT_TOOL_PREFIX}_${operation}`;
}

export function parseMetaToolOperation(
  toolName: string,
  prefix?: string,
  compact = false
): MetaToolOperation | undefined {
  const expectedPrefix = `${prefix ?? DEFAULT_TOOL_PREFIX}_`;
  if (!toolName.startsWith(expectedPrefix)) return undefined;
  const suffix = toolName.slice(expectedPrefix.length);
  if (compact && suffix === "describe_tool") return suffix;
  return META_TOOL_OPERATION_SET.has(suffix)
    ? (suffix as MetaToolOperation)
    : undefined;
}

export function isMetaToolName(toolName: string, prefix?: string): boolean {
  return parseMetaToolOperation(toolName, prefix) !== undefined;
}

export function isMetaGetResultInvocation(
  args: unknown,
  prefix?: string
): args is { arguments?: unknown } {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return false;
  }
  const record = args as Record<string, unknown>;
  const effective = prefix ?? DEFAULT_TOOL_PREFIX;
  return (
    record.tool === metaToolName("get_result", effective) &&
    (record.server === undefined ||
      record.server === effective ||
      record.server === DEFAULT_TOOL_PREFIX)
  );
}

export function inferToolPrefixFromToolList(
  tools: readonly Pick<Tool, "name">[]
): string | undefined {
  const names = new Set(tools.map((tool) => tool.name));
  for (const name of names) {
    if (!name.endsWith("_call")) continue;
    const candidate = name.slice(0, -"_call".length);
    if (!TOOL_PREFIX_PATTERN.test(candidate) || candidate.length > MAX_TOOL_PREFIX_LENGTH) {
      continue;
    }
    if (
      (names.has(`${candidate}_status`) || names.has(`${candidate}_describe_tool`)) &&
      names.has(`${candidate}_search_tools`)
    ) {
      return candidate;
    }
  }
  return undefined;
}

export interface MetaToolCollision {
  server: string;
  toolName: string;
  qualifiedName: string;
  operation: MetaToolOperation;
}

export function findMetaToolCollisions(
  tools: ReadonlyArray<{ qualifiedName: string; server: string; tool: Tool }>,
  prefix?: string,
  compact = false
): MetaToolCollision[] {
  const effective = normalizeToolPrefix(prefix);
  const collisions: MetaToolCollision[] = [];
  for (const entry of tools) {
    const operation = parseMetaToolOperation(entry.qualifiedName, effective, compact);
    if (operation) {
      collisions.push({
        server: entry.server,
        toolName: entry.tool.name,
        qualifiedName: entry.qualifiedName,
        operation,
      });
    }
  }
  return collisions;
}

export function formatMetaToolCollisionError(
  collisions: readonly MetaToolCollision[],
  prefix?: string
): string {
  const effective = prefix ?? DEFAULT_TOOL_PREFIX;
  const details = collisions
    .map((collision) => `"${collision.qualifiedName}" (server "${collision.server}")`)
    .join(", ");
  return (
    `Meta-tool name collision with toolPrefix "${effective}": downstream tool(s) ${details} ` +
    `conflict with exposed meta-tool names. Choose a different toolPrefix or rename/filter the downstream server's tools.`
  );
}

/**
 * Build meta-tool definitions with the configured prefix (default: "callmux").
 */
export function buildMetaTools(prefix?: string, compact = false): Tool[] {
  const effectivePrefix = normalizeToolPrefix(prefix);
  const callTool = metaToolName("call", effectivePrefix);
  const getResultTool = metaToolName("get_result", effectivePrefix);
  const searchToolsTool = metaToolName("search_tools", effectivePrefix);

  const tools: Tool[] = [
  {
    name: metaToolName("parallel", effectivePrefix),
    description:
      "Run independent calls concurrently: {calls:[{tool,server?,arguments}]}. " +
      "Returns status, counts, failedIndexes and per-call results; retry only failedIndexes.",
    inputSchema: {
      type: "object" as const,
      properties: {
        calls: {
          type: "array",
          description: "Array of tool calls to execute concurrently",
          items: {
            type: "object",
            properties: {
              server: {
                type: "string",
                description: "Target server name (optional if only one server configured)",
              },
              tool: { type: "string", description: "Tool name to call" },
              arguments: {
                type: "object",
                description: "Arguments to pass to the tool",
              },
              timeoutMs: {
                type: "integer",
                minimum: 1,
                description:
                  "Optional timeout in milliseconds for this downstream tool call.",
              },
              cwd: {
                type: "string",
                description:
                  "Optional absolute cwd override for session-cwd stdio servers.",
              },
            },
            required: ["tool"],
            additionalProperties: false,
          },
        },
        detail: DETAIL_PROPERTY,
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["calls"],
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("batch", effectivePrefix),
    description:
      'Call one tool per item: {"tool":"get_item","items":[{"arguments":{"id":"1"}}]}; flat items [{"id":"1"}] also work. ' +
      "Retry only failedIndexes.",
    inputSchema: {
      type: "object" as const,
      properties: {
        server: {
          type: "string",
          description: "Target server name (optional if only one server)",
        },
        tool: { type: "string", description: "Tool name to call for each item" },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          description:
            "Optional timeout in milliseconds applied to each item unless the item sets timeoutMs.",
        },
        cwd: {
          type: "string",
          description:
            "Optional absolute cwd override applied to each item unless the item sets cwd.",
        },
        items: {
          type: "array",
          description: "One entry per call: {arguments:{...}} or flat argument object",
          items: BATCH_ITEM_SCHEMA,
        },
        detail: DETAIL_PROPERTY,
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["tool", "items"],
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("pipeline", effectivePrefix),
    description:
      "Run dependent steps in order: {steps:[{tool,arguments,inputMapping}]}. " +
      "On failure it stops and returns status=failed, failedStep and prior outputs.",
    inputSchema: {
      type: "object" as const,
      properties: {
        steps: {
          type: "array",
          description: "Ordered array of tool calls to execute sequentially",
          items: {
            type: "object",
            properties: {
              server: { type: "string", description: "Target server name (optional)" },
              tool: { type: "string", description: "Tool name" },
              arguments: { type: "object", description: "Base arguments" },
              timeoutMs: {
                type: "integer",
                minimum: 1,
                description:
                  "Optional timeout in milliseconds for this downstream tool call.",
              },
              cwd: {
                type: "string",
                description:
                  "Optional absolute cwd override for session-cwd stdio servers.",
              },
              inputMapping: {
                type: "object",
                description:
                  'Argument name -> expression on the previous result: "$text" (full text), "$json" (parsed JSON) or "$json.field.path".',
                additionalProperties: { type: "string" },
              },
              onMappingMissing: {
                type: "string",
                description:
                  'Behavior when inputMapping entries cannot be resolved. Default "continue" preserves recoverable behavior; "fail" stops before executing the step.',
                enum: ["continue", "fail"],
              },
            },
            required: ["tool"],
            additionalProperties: false,
          },
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  {
    name: searchToolsTool,
    description:
      "Find downstream tools by name, server, description or field. Returns signatures (? marks optional inputs). " +
      "Use includeSchema:true for full input schemas.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description:
            "Search query. Empty or omitted returns the first available tools.",
        },
        server: {
          type: "string",
          description: "Optional server name filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Max results to return (default 10, max 50).",
        },
        descriptionMaxLength: {
          type: "integer",
          minimum: 0,
          description:
            "Max chars per tool description. 0 disables truncation for this call; omit uses the config default.",
        },
        includeSchema: {
          type: "boolean",
          description:
            "Include each result's full inputSchema (types, required, enums). Default false keeps results compact.",
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: getResultTool,
    description:
      "Page a stored result by ref: {ref,path?,offset?,limit?,fields?,search?}. " +
      `If deferred, use ${callTool} with tool=${getResultTool} and arguments={ref}.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        ref: {
          type: "string",
          description: "Result ref returned in _callmux.ref by a truncated response.",
        },
        path: {
          type: "string",
          description:
            "Optional dot path inside the stored result, for example preview.items or content.",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Start offset for arrays or strings (default 0).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Items to return for arrays, or chunks of about 200 chars for strings (default 50, max 100).",
        },
        fields: {
          type: "array",
          description: "Optional field projection for arrays of objects.",
          items: { type: "string" },
        },
        search: {
          type: "string",
          description: "Optional case-insensitive text search before pagination.",
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["ref"],
      additionalProperties: false,
    },
  },
  {
    name: callTool,
    description:
      "Call one tool: {tool,server?,arguments}; server is optional if the name is unique. " +
      `Find it via ${searchToolsTool}. tool=${getResultTool} pages refs.`,
    inputSchema: {
      type: "object" as const,
      properties: {
        tool: {
          type: "string",
          description:
            "Tool name to call. Use original name with server param, or qualified name " +
            "(e.g. github__get_issue) without server param in multi-server setups.",
        },
        server: {
          type: "string",
          description: "Target server name (optional if only one server configured)",
        },
        arguments: {
          type: "object",
          description: "Arguments to pass to the tool",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          description: "Optional timeout in milliseconds for this downstream tool call.",
        },
        cwd: {
          type: "string",
          description: "Optional absolute cwd override for session-cwd stdio servers.",
        },
        forceReconnect: {
          type: "boolean",
          description:
            "Force an immediate reconnect attempt when the target server is in reconnect backoff.",
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["tool"],
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("dry_run", effectivePrefix),
    description:
      "Preview call/parallel/batch/pipeline input without executing: resolves routing and $file/$text refs; " +
      "returns planned calls, warnings and per-call errors.",
    inputSchema: {
      type: "object" as const,
      properties: {
        mode: {
          type: "string",
          description: 'Optional explicit mode: "call", "parallel", "batch", or "pipeline".',
        },
        tool: { type: "string", description: "Tool name for call/batch mode" },
        server: { type: "string", description: "Optional server hint for call/batch mode" },
        arguments: { type: "object", description: "Arguments for call mode" },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          description: "Optional timeout in milliseconds for call/batch mode.",
        },
        cwd: {
          type: "string",
          description: "Optional absolute cwd override for call/batch mode.",
        },
        calls: {
          type: "array",
          description: "Parallel mode calls",
          items: {
            type: "object",
            properties: {
              server: { type: "string" },
              tool: { type: "string" },
              arguments: { type: "object" },
              timeoutMs: { type: "integer", minimum: 1 },
              cwd: { type: "string" },
            },
            required: ["tool"],
            additionalProperties: false,
          },
        },
        items: {
          type: "array",
          description: "Batch mode items: {arguments:{...}} or flat argument object",
          items: BATCH_ITEM_SCHEMA,
        },
        steps: {
          type: "array",
          description: "Pipeline mode steps",
          items: {
            type: "object",
            properties: {
              server: { type: "string" },
              tool: { type: "string" },
              arguments: { type: "object" },
              timeoutMs: { type: "integer", minimum: 1 },
              cwd: { type: "string" },
              inputMapping: {
                type: "object",
                additionalProperties: { type: "string" },
              },
              onMappingMissing: {
                type: "string",
                enum: ["continue", "fail"],
              },
            },
            required: ["tool"],
            additionalProperties: false,
          },
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("recipe_run", effectivePrefix),
    description:
      "Run a named recipe from callmux config. Recipes expand into call, parallel, batch, " +
      "or pipeline meta-tool calls and support structured parameter substitution.",
    inputSchema: {
      type: "object" as const,
      properties: {
        recipe: {
          type: "string",
          description: "Configured recipe name to run",
        },
        arguments: {
          type: "object",
          description: "Runtime values for { \"$param\": \"name\" } placeholders in the recipe",
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["recipe"],
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("recipe_dry_run", effectivePrefix),
    description:
      "Preview a named recipe without executing: expands parameters, then validates routing, " +
      "argument refs, cache-hit candidates and per-call errors.",
    inputSchema: {
      type: "object" as const,
      properties: {
        recipe: {
          type: "string",
          description: "Configured recipe name to preview",
        },
        arguments: {
          type: "object",
          description: "Runtime values for { \"$param\": \"name\" } placeholders in the recipe",
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      required: ["recipe"],
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("cache_clear", effectivePrefix),
    description: "Clear the callmux result cache. Optionally scope by tool name and/or server.",
    inputSchema: {
      type: "object" as const,
      properties: {
        tool: {
          type: "string",
          description: "Tool name to clear cache for (omit to clear all)",
        },
        server: {
          type: "string",
          description: "Server name to clear cache for (omit to clear all servers)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: metaToolName("status", effectivePrefix),
    description:
      "Check callmux and downstream server health. Returns instance identity, servers, tools, " +
      "cache stats and config. Use it when routing fails.",
    inputSchema: {
      type: "object" as const,
      properties: {
        server: {
          type: "string",
          description: "Check a specific server (omit to check all)",
        },
        descriptions: {
          type: "boolean",
          description: "Include tool descriptions in output (default false)",
        },
        cacheEligibility: {
          type: "boolean",
          description: "Include per-tool cache eligibility and exclusion reasons (default false).",
        },
        descriptionMaxLength: {
          type: "integer",
          minimum: 0,
          description:
            "Max chars per tool description. Truncated values end with '...'. " +
            "0 or omit = no limit. Only applies when descriptions is true.",
        },
        recommendations: {
          type: "boolean",
          description:
            "Include lightweight guidance on which callmux meta-tool to use for common patterns (default true).",
        },
        sessions: {
          type: "boolean",
          description:
            "Include listener session cwd diagnostics and scoped stdio client state when running in shared listener mode (default false).",
        },
        outputFormat: OUTPUT_FORMAT_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  ];
  if (!compact) return tools;

  return [
    ...tools.filter(({ name }) => name === searchToolsTool || name === callTool),
    {
      name: metaToolName("describe_tool", effectivePrefix),
      description: `Get the full definition and input schema of one tool found by ${searchToolsTool}.`,
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "Qualified tool name, or original name with server." },
          server: { type: "string" },
          outputFormat: OUTPUT_FORMAT_PROPERTY,
        },
        required: ["tool"],
        additionalProperties: false,
      },
    },
  ];
}

/**
 * Meta-tool definitions that callmux exposes alongside proxied tools (default prefix).
 */
export const META_TOOLS: Tool[] = buildMetaTools(DEFAULT_TOOL_PREFIX);
