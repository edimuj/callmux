[< Back to README](../README.md)

# Meta-Only Mode

## The Problem: Tool-Listing Bloat

Every tool definition in the system prompt costs tokens on every API turn. With multiple servers, 50-100+ tool definitions can dominate the prompt, and they're re-processed by the model on every single message, even when the agent only uses a few tools.

**Meta-only mode** hides all proxied tools and exposes the 11 callmux meta-tools by default. The agent discovers available tools via `callmux_search_tools` or `callmux_status` and invokes them through `callmux_call`, recipes, or the batch/parallel meta-tools.

This is the inverse of `exposeMetaTools: false`. Use `metaOnly: true` when you want only `callmux_*` meta-tools listed. Use `exposeMetaTools: false` when you want only proxied downstream tools listed. Config loading rejects `metaOnly: true` together with `exposeMetaTools: false` because that would expose no tools.

| | Standard Mode | Meta-Only Mode |
|:---|:---|:---|
| Tools in listing | All downstream + 11 meta-tools | 11 meta-tools only |
| Single tool call | Direct by name | `callmux_call` |
| Tool discovery | Automatic (in listing) | `callmux_search_tools` or `callmux_status` with `descriptions: true` |
| System prompt size | Grows with server count | Fixed at 11 tools |

---

## Compact discovery

Set `compactMetaTools` to list exactly three tools. This turns on meta-only mode and uses your configured prefix (default `callmux`).

```json
{
  "compactMetaTools": true,
  "toolPrefix": "acme",
  "servers": { "records": { "command": "node", "args": ["records.js"] } }
}
```

1. Call `acme_search_tools` with `{"query":"lookup"}`.
2. Pass the result’s exact `tool` value to `acme_describe_tool`, for example `{"tool":"lookup"}`. It returns the downstream definition including the full input schema. You can also supply the original name and `server`.
3. Call `acme_call` with `{"tool":"lookup","arguments":{"id":42}}`.

For a truncated response, pass the supplied `_callmux.retrieval.viaCallmuxCall.arguments` to `acme_call`. Compact discovery changes the listing only. Hidden operations remain callable by name. Use authorization rules to restrict access.

## Enabling Meta-Only Mode

Three ways:

**Config file:**
```json
{
  "metaOnly": true,
  "descriptionMaxLength": 80
}
```

**CLI flag:**
```bash
callmux --meta-only
```

**Setup wizard:**
```bash
callmux setup   # offers meta-only as an option
```

### Customizing the Meta-Tool Prefix

Embedding products can expose the 11 meta-tools under their own namespace instead of `callmux_` by setting `toolPrefix` in config (or passing `--tool-prefix <prefix>` on the CLI):

```json
{
  "metaOnly": true,
  "toolPrefix": "acme"
}
```

With `"toolPrefix": "acme"`, `tools/list` exposes `acme_search_tools`, `acme_call`, `acme_parallel`, `acme_batch`, `acme_pipeline`, `acme_get_result`, `acme_dry_run`, `acme_recipe_run`, `acme_recipe_dry_run`, `acme_cache_clear`, and `acme_status` — with no `callmux_*` tool names. All tool descriptions, status recommendations, `tool_not_found` hints, and truncated-response retrieval hints (`_callmux.retrieval` and `_callmux.retrieval.viaCallmuxCall`) emit the configured names (`acme_get_result`, `acme_call`, etc.).

The `_callmux` response envelope key (and the `viaCallmuxCall` field name inside `_callmux.retrieval`) intentionally stay stable as protocol field names across all `toolPrefix` values so parsers and client wrappers do not break when the prefix changes.

Startup validates `toolPrefix` against the MCP tool-name charset and fails with a clear error if any proxied downstream tool exposes a name that collides with one of the prefixed meta-tools.

---

## How the Agent Works

In meta-only mode, the agent follows this workflow:

### 1. Discover available servers

```json
// callmux_status (no args)
-> Returns: server names, tool counts, cache state, mode
```

### 2. Search tools

```json
// callmux_search_tools
{ "query": "github issue", "limit": 5 }
-> Returns matching callable tool names, servers, descriptions, scores, and input field hints
```

Use `server` to narrow results when you already know the target downstream server. Each match includes a compact `signature` such as `get_item(id: string, verbose?: boolean)`. The `?` marks optional fields. Replace the signature by adding `"includeSchema": true` to get each result's full `inputSchema` (types, `required`, enums) before you call the tool.

Each result's `schemaVersion` is a SHA-256 hex digest of its input schema, with object keys sorted recursively and array order preserved. Compare this value to the version saved with a cached signature after callmux refreshes the downstream tool list; a different version means the input schema changed. Description and output schema changes do not affect it.

### 3. List tools

```json
// callmux_status with descriptions
{ "descriptions": true, "descriptionMaxLength": 80 }
-> Returns: tool names + truncated descriptions per server
```

This is useful for browsing the whole exposed surface. Use `descriptionMaxLength` to control description verbosity.

### 4. Call tools

Single tool call:
```json
// callmux_call
{ "tool": "get_issue", "server": "github", "arguments": { "number": 42 }, "timeoutMs": 300000, "cwd": "/work/repo" }
```

Parallel calls:
```json
// callmux_parallel
{
  "calls": [
    { "tool": "get_issue", "server": "github", "arguments": { "number": 1 }, "timeoutMs": 300000, "cwd": "/work/repo" },
    { "tool": "get_issue", "server": "github", "arguments": { "number": 2 } }
  ]
}
```

`timeoutMs` is optional. When set on a meta-tool call, it overrides the server/global timeout for that downstream call. If no meta `timeoutMs` is set, callmux also honors a downstream argument named `timeoutMs` or `timeout` as that call's timeout budget, while still forwarding the argument to the downstream tool.
`cwd` is optional and must be an absolute path. For session-cwd stdio servers, it overrides request/session cwd for that downstream call.

If a downstream response is too large, callmux returns a `_callmux.ref` with a compact preview. Page through the full stored result with:

```json
// callmux_get_result
{ "ref": "r_...", "offset": 0, "limit": 50, "fields": ["id", "name"] }
```

The truncated response also includes `_callmux.shape` and `_callmux.retrieval`:

- `_callmux.shape` describes the stored data type, item counts, object keys, and useful array paths.
- `_callmux.retrieval.arguments` is a ready-to-call first-page argument object.
- `_callmux.retrieval.supports` documents `path`, `offset`, `limit`, `fields`, and `search` semantics inline.

If your MCP client defers `callmux_get_result`, use the fallback carried in `_callmux.retrieval.viaCallmuxCall.arguments`:

```json
// callmux_call
{
  "tool": "callmux_get_result",
  "arguments": { "ref": "r_...", "offset": 0, "limit": 50 }
}
```

Batch, pipeline, and recipe calls work identically to standard mode.

---

## Error Handling

`callmux_call` preserves downstream failures just like a direct call. A JSON-RPC error reaches the caller with its original numeric `code`, `message`, and optional `data`. A tool result with `isError: true` stays a result, including its content, structured content, and metadata, even when you request TOON output.

If `server` is wrong, `callmux_call` returns a structured `tool_resolution_failed` error with the instance identity and available server names, so the agent can self-correct without another status call.

---

## Tool Filtering + Meta-Only

Per-server `tools: [...]` whitelists still apply. They filter what `callmux_call` can invoke and what `callmux_status` reports. This lets you hide tools even from discovery.

---

## When to Use Meta-Only

- **Many servers (5+)** - system prompt savings become significant
- **Token-sensitive deployments** - every token in the system prompt compounds across the session
- **Consistent interface** - system prompt size never changes regardless of how many servers you add
- **Agents that struggle with large tool listings** - some models perform worse with 50+ tool definitions

---

## When to Skip It

- **Single server with few tools** - the overhead of `callmux_status` + `callmux_call` exceeds the savings
- **Agents that benefit from seeing all tools upfront** - some workflows are faster when the agent can call tools directly by name

---

## See Also

- [Config Reference](config-reference.md) - `metaOnly`, `toolPrefix`, `descriptionMaxLength` fields
- [Recipes](recipes.md) - recipes work in meta-only mode without changes
