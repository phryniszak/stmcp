import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StmcpError, withErrorHandling } from "../errors.js";
import { ensureSafeExpression } from "./guards.js";
import { quoteMiArg } from "../util.js";
import { AFFECTS_TARGET, READ_ONLY, SESSION_ONLY } from "./common.js";
import type { ToolDeps } from "./context.js";
import type { BreakpointInfo } from "../types.js";

export function registerBreakpointTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "breakpoint_set",
    {
      title: "Set a breakpoint",
      annotations: AFFECTS_TARGET,
      description: "Sets a breakpoint by file:line (e.g. main.c:42), symbol name (e.g. main), or address (e.g. *0x08000200).",
      inputSchema: {
        sessionId: z.string(),
        location: z.string(),
        temporary: z.boolean().optional().describe("Deleted automatically after the first hit (default: false)"),
        condition: z.string().optional().describe("Conditional expression, e.g. 'count == 5'"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; location: string; temporary?: boolean; condition?: string }) => {
      const session = deps.sessions.get(args.sessionId);
      if (args.location.startsWith("-")) {
        throw new StmcpError("INVALID_PARAMS", "location must be file:line, a symbol or *address, not an option");
      }
      ensureSafeExpression(args.location);
      ensureSafeExpression(args.condition ?? "");
      let cmd = "-break-insert";
      if (args.temporary) cmd += " -t";
      if (args.condition) cmd += ` -c ${quoteMiArg(args.condition)}`;
      cmd += ` ${quoteMiArg(args.location)}`;

      const result = await session.gdbMi.sendCommand(cmd);
      session.touch();
      const bkpt = (result.bkpt ?? {}) as Record<string, unknown>;
      const info: BreakpointInfo = {
        number: String(bkpt.number ?? ""),
        location: args.location,
        temporary: Boolean(args.temporary),
        condition: args.condition,
        raw: bkpt,
      };
      session.breakpoints.set(info.number, info);
      return info;
    })
  );

  server.registerTool(
    "breakpoint_clear",
    {
      title: "Clear a breakpoint",
      annotations: SESSION_ONLY,
      description: "Deletes a previously set breakpoint by its number.",
      inputSchema: { sessionId: z.string(), breakpointNumber: z.string().describe("Breakpoint number as returned by breakpoint_set") },
    },
    withErrorHandling(async (args: { sessionId: string; breakpointNumber: string }) => {
      const session = deps.sessions.get(args.sessionId);
      if (!session.breakpoints.has(args.breakpointNumber)) {
        throw new StmcpError("NOT_FOUND", `no tracked breakpoint #${args.breakpointNumber} on this session`);
      }
      await session.gdbMi.sendCommand(`-break-delete ${args.breakpointNumber}`);
      session.breakpoints.delete(args.breakpointNumber);
      session.touch();
      return { cleared: args.breakpointNumber };
    })
  );

  server.registerTool(
    "breakpoint_list",
    {
      title: "List breakpoints",
      annotations: READ_ONLY,
      description: "Lists breakpoints currently tracked on a session (those set via breakpoint_set).",
      inputSchema: { sessionId: z.string() },
    },
    withErrorHandling(async (args: { sessionId: string }) => {
      const session = deps.sessions.get(args.sessionId);
      return { breakpoints: [...session.breakpoints.values()] };
    })
  );
}
