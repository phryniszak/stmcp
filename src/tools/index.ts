import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerProbeTools } from "./probe.js";
import { registerSessionTools } from "./sessionTools.js";
import { registerFlashTools } from "./flashTools.js";
import { registerExecTools } from "./execTools.js";
import { registerBreakpointTools } from "./breakpointTools.js";
import { registerMemoryTools } from "./memoryTools.js";
import { registerRegisterTools } from "./registerTools.js";
import { registerEvalTools } from "./evalTools.js";
import type { ToolDeps } from "./context.js";

export function registerAllTools(server: McpServer, deps: ToolDeps): void {
  registerProbeTools(server, deps);
  registerSessionTools(server, deps);
  registerFlashTools(server, deps);
  registerExecTools(server, deps);
  registerBreakpointTools(server, deps);
  registerMemoryTools(server, deps);
  registerRegisterTools(server, deps);
  registerEvalTools(server, deps);
}
