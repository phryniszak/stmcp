import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StmcpError, withErrorHandling } from "../errors.js";
import { AFFECTS_TARGET } from "./common.js";
import type { ToolDeps } from "./context.js";

export function registerExecTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "debug_run",
    {
      title: "Resume execution",
      annotations: AFFECTS_TARGET,
      description: "Resumes (continues) the target and waits for it to stop again (e.g. a breakpoint), up to a timeout.",
      inputSchema: {
        sessionId: z.string(),
        waitForStopMs: z.number().optional().describe("How long to wait for a stop before returning 'running' (default: 5000)"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; waitForStopMs?: number }) => {
      const session = deps.sessions.get(args.sessionId);
      await session.gdbMi.sendCommand("-exec-continue");
      session.touch();
      const stop = await session.gdbMi.waitForStopped(args.waitForStopMs ?? 5000);
      if (!stop) return { status: "running", note: "target has not stopped yet; call debug_halt or debug_session_status" };
      return { status: "stopped", ...stop };
    })
  );

  server.registerTool(
    "debug_halt",
    {
      title: "Halt execution",
      annotations: AFFECTS_TARGET,
      description: "Interrupts the running target. Fails with TIMEOUT if the target does not confirm that it stopped.",
      inputSchema: { sessionId: z.string() },
    },
    withErrorHandling(async (args: { sessionId: string }) => {
      const session = deps.sessions.get(args.sessionId);
      if (!session.gdbMi.isRunning) return { status: "stopped", note: "target was already halted", ...session.lastStop };
      const stopped = session.gdbMi.waitForStopped(5000); // listen first, the stop can come right away
      await session.gdbMi.sendCommand("-exec-interrupt");
      const stop = await stopped;
      session.touch();
      if (!stop) throw new StmcpError("TIMEOUT", "the target did not confirm the halt within 5 s; it may still be running");
      return { status: "stopped", ...stop };
    })
  );

  server.registerTool(
    "debug_reset",
    {
      title: "Reset the target",
      annotations: AFFECTS_TARGET,
      description: "Resets the target via ST-LINK_gdbserver's `monitor reset` command, optionally resuming afterward.",
      inputSchema: {
        sessionId: z.string(),
        halt: z.boolean().optional().describe("Stay halted after reset (default: true — set false to resume immediately)"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; halt?: boolean }) => {
      const session = deps.sessions.get(args.sessionId);
      // Confirmed live against real hardware: ST-LINK_gdbserver's monitor command set is
      // {help, reset, flash mass_erase, flash set_parallelism_mode, led blink, ReadAPEx,
      // ReadMemAP, halt, swv} — "reset halt"/"reset run" are NOT valid subcommands (they error
      // with "Protocol error with Rcmd: 05"). Bare `monitor reset` already leaves the core halted
      // (no separate halt step needed, and it does not emit an async *stopped record), so
      // halt:false is implemented as an explicit resume afterward instead.
      await session.gdbMi.sendCommand('-interpreter-exec console "monitor reset"', { timeoutMs: 10000 });
      session.touch();

      if (args.halt === false) {
        await session.gdbMi.sendCommand("-exec-continue");
        return { reset: true, halted: false };
      }

      const pc = await session.gdbMi.sendCommand("-data-evaluate-expression $pc");
      return { reset: true, halted: true, pc: pc.value };
    })
  );

  server.registerTool(
    "debug_step",
    {
      title: "Single-step",
      annotations: AFFECTS_TARGET,
      description: "Steps the target: 'over' (next line, step over calls), 'into' (step into calls), or 'out' (finish the current function).",
      inputSchema: {
        sessionId: z.string(),
        mode: z.enum(["over", "into", "out"]).optional().describe("default: over"),
        waitForStopMs: z.number().optional(),
      },
    },
    withErrorHandling(async (args: { sessionId: string; mode?: "over" | "into" | "out"; waitForStopMs?: number }) => {
      const session = deps.sessions.get(args.sessionId);
      const cmd = args.mode === "into" ? "-exec-step" : args.mode === "out" ? "-exec-finish" : "-exec-next";
      await session.gdbMi.sendCommand(cmd);
      session.touch();
      const stop = await session.gdbMi.waitForStopped(args.waitForStopMs ?? 5000);
      if (!stop) return { status: "running" };
      return { status: "stopped", ...stop };
    })
  );
}
