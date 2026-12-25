import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withErrorHandling } from "../errors.js";
import { requireToolPath } from "../config.js";
import { listProbes } from "../process/programmerCli.js";
import { READ_ONLY } from "./common.js";
import type { ToolDeps } from "./context.js";

export function registerProbeTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "list_probes",
    {
      title: "List ST-LINK probes",
      annotations: READ_ONLY,
      description:
        "Lists connected ST-LINK probes via STM32_Programmer_CLI. Returns an empty list (not an error) if none are attached.",
      inputSchema: {},
    },
    withErrorHandling(async () => {
      const cliPath = requireToolPath(deps.config.tools.programmerCli, "STM32_Programmer_CLI");
      const probes = await listProbes(cliPath);
      return { probes };
    })
  );
}
