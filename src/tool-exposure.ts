import type { Tool } from "./mcp-sdk/types.js";
import { parseMetaToolOperation } from "./meta-tools.js";
import { toolForResponseShield } from "./response-store.js";
import { compressToolForExposure } from "./schema-compression.js";
import type { CallmuxConfig } from "./types.js";
import type { UpstreamManager } from "./upstream.js";

export function shouldExposeMetaTools(config: CallmuxConfig): boolean {
  return !config.directTools && (config.exposeMetaTools ?? true);
}

export function exposedTools(
  config: CallmuxConfig,
  upstream: UpstreamManager,
  definitions: Tool[],
  toolPrefix: string
): Tool[] {
  const metaTools = shouldExposeMetaTools(config)
    ? definitions.map((tool) =>
        compressToolForExposure(tool, config.schemaCompression)
      )
    : [];
  if (config.metaOnly || config.compactMetaTools) return metaTools;
  const proxiedTools: Tool[] = [];
  for (const { qualifiedName, server, tool } of upstream.getTools()) {
    if (parseMetaToolOperation(qualifiedName, toolPrefix) !== undefined) {
      process.stderr.write(
        `[callmux] Skipping downstream tool "${qualifiedName}" from server "${server}": collides with meta-tool under toolPrefix "${toolPrefix}"\n`
      );
      continue;
    }
    const serverCfg = config.servers[server];
    const eager = serverCfg?.alwaysLoad;
    const base = eager?.includes(tool.name)
      ? { ...tool, name: qualifiedName, _meta: { ...tool._meta, "anthropic/alwaysLoad": true } }
      : { ...tool, name: qualifiedName };
    proxiedTools.push(
      compressToolForExposure(
        toolForResponseShield(base, config, { tool: tool.name, server }),
        config.schemaCompression,
        serverCfg?.schemaCompression
      )
    );
  }
  return [...proxiedTools, ...metaTools];
}
