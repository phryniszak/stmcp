import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withErrorHandling } from "../errors.js";
import { ensureSafeExpression } from "./guards.js";
import { quoteMiArg } from "../util.js";
import { READ_ONLY } from "./common.js";
import type { ToolDeps } from "./context.js";

export function registerEvalTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "evaluate_expression",
    {
      title: "Evaluate an expression",
      annotations: READ_ONLY,
      description:
        "Symbol-aware expression evaluation in the current frame via gdb's -data-evaluate-expression — reads " +
        "globals/locals by name, struct/array member access, pointer dereference, arithmetic, etc. Read-only: assignments and calls to target functions are refused; " +
        "use memory_write or register_write to change something.",
      inputSchema: {
        sessionId: z.string(),
        expression: z.string().describe("e.g. 'my_global', 'some_struct.field', '*(int*)0x20000000', 'my_array[3]'"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; expression: string }) => {
      const session = deps.sessions.get(args.sessionId);
      ensureSafeExpression(args.expression);
      const result = await session.gdbMi.sendCommand(`-data-evaluate-expression ${quoteMiArg(args.expression)}`);
      session.touch();
      return { expression: args.expression, value: result.value };
    })
  );
}
