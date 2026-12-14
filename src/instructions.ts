import { metaToolName, normalizeToolPrefix } from "./meta-tools.js";

export type AgentInstructionsProfile = "generic" | "codex" | "claude";
export type AgentInstructionsMode = "standard" | "meta-only";

interface AgentInstructionsOptions {
  profile?: AgentInstructionsProfile;
  mode?: AgentInstructionsMode;
  toolPrefix?: string;
}

export function renderAgentInstructions(
  options: AgentInstructionsOptions = {}
): string {
  const profile = options.profile ?? "generic";
  const mode = options.mode ?? "standard";
  const toolPrefix = normalizeToolPrefix(options.toolPrefix);
  const parallelTool = metaToolName("parallel", toolPrefix);
  const batchTool = metaToolName("batch", toolPrefix);
  const pipelineTool = metaToolName("pipeline", toolPrefix);
  const callTool = metaToolName("call", toolPrefix);
  const getResultTool = metaToolName("get_result", toolPrefix);
  const dryRunTool = metaToolName("dry_run", toolPrefix);
  const searchToolsTool = metaToolName("search_tools", toolPrefix);
  const statusTool = metaToolName("status", toolPrefix);
  const lines = [
    "# callmux Agent Instructions",
    "",
    `Profile: ${profile}`,
    `Mode: ${mode}`,
    "",
    `- Prefer \`${parallelTool}\` for independent calls and \`${batchTool}\` for many calls to the same tool.`,
    `- Use \`${pipelineTool}\` for dependent steps. Results include \`status\`, \`failedStep\`, \`mappedArguments\`, and \`skippedMappings\`.`,
    "- For required pipeline mappings, set `onMappingMissing: \"fail\"` so missing IDs/targets stop before side effects.",
    `- Retry only failed \`failedIndexes\` from \`${parallelTool}\` or \`${batchTool}\`; successful siblings are already complete.`,
    "- Batch items may be `{ arguments: {...} }` or flat argument objects; flat `cwd`/`timeoutMs` are callmux overrides, so wrap items to send those keys only downstream.",
    `- Use \`detail: "brief"\` on large \`${parallelTool}\`/\`${batchTool}\` fan-outs: the response stays within the shield size limit, every failure index stays listed, and the full results are at \`full.ref\` (path \`results.<index>\`).`,
    `- Use \`${callTool}\` when direct downstream tools are hidden or when \`${getResultTool}\` is deferred by the client.`,
    `- Run \`${dryRunTool}\` before mutating multi-step workflows; treat per-item \`warnings\` as safety issues to fix first.`,
    "- Use absolute `cwd` overrides for session-cwd stdio tools when client cwd/roots are unreliable.",
    "- Use `$file` or `$text` for markdown/string fields such as issue `body`, `description`, `comment`, `text`, or `content`.",
    "- Use `$jsonFile` or `$yamlFile` only when the downstream field expects structured data.",
    "- `$json` and `$json.path` are pipeline `inputMapping` expressions only; never put literal `$json` in normal arguments.",
    `- If a response is shielded/truncated, follow \`_callmux.retrieval\` with \`${getResultTool}\` to page/filter/project the stored result.`,
    "- Use `outputFormat: \"toon\"` or `\"auto\"` on large tabular meta-tool outputs when model-facing JSON is too verbose.",
    `- Prefer \`${searchToolsTool}\` or \`${statusTool}\` to discover wrapped tools instead of guessing names; add \`includeSchema: true\` for full input schemas including enums and nested fields.`,
    "- Long-tail tools you rarely need: use the `callmux` CLI (`call`, `tools list/schema/search`, `parallel`/`batch`/`pipeline`) so their schemas never load into context; keep hot/frequent tools on this MCP connection for structured results and richer error detail.",
    "- Downstream secrets (API tokens, env vars) live only in the callmux server config; neither MCP nor CLI callers ever see them, only tool names, arguments, and results.",
    "- Authorization is enforced per tool on the server for both transports — a denied call returns the same `authorization_denied` error over MCP or the CLI.",
  ];

  if (mode === "meta-only") {
    lines.push(
      `- In meta-only mode, discover downstream tools first, then call them through \`${callTool}\`, recipes, or fan-out meta-tools.`
    );
  }

  return `${lines.join("\n")}\n`;
}
