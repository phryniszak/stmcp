import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withErrorHandling } from "../errors.js";
import type { ToolDeps } from "./context.js";

export function registerEvalTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "evaluate_expression",
    {
      title: "Evaluate an expression",
      description:
        "Symbol-aware expression evaluation in the current frame via gdb's -data-evaluate-expression — reads " +
        "globals/locals by name, struct/array member access, pointer dereference, arithmetic, etc.",
      inputSchema: {
        sessionId: z.string(),
        expression: z.string().describe("e.g. 'my_global', 'some_struct.field', '*(int*)0x20000000', 'my_array[3]'"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; expression: string }) => {
      const session = deps.sessions.get(args.sessionId);
      // -data-evaluate-expression takes the rest of the MI line verbatim as the expression.
      const result = await session.gdbMi.sendCommand(`-data-evaluate-expression ${args.expression}`);
      session.touch();
      return { expression: args.expression, value: result.value };
    })
  );
}
