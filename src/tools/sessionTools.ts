import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withErrorHandling } from "../errors.js";
import { resolveAllowedFilePath } from "./guards.js";
import type { ToolDeps } from "./context.js";

export function registerSessionTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "debug_connect",
    {
      title: "Connect a debug session",
      description:
        "Starts a debug session: spawns ST-LINK_gdbserver and arm-none-eabi-gdb (MI2), loads ELF symbols, and connects via `target extended-remote`.",
      inputSchema: {
        elfPath: z.string().describe("Path to the .elf file with debug symbols to load"),
        device: z.string().optional().describe(`MCU device, e.g. STM32G431CBTx (default: ${deps.config.defaultDevice})`),
        interface: z.enum(["swd", "jtag"]).optional().describe(`default: ${deps.config.defaultInterface}`),
        serial: z.string().optional().describe("ST-LINK serial number; omit to auto-select if exactly one probe is attached"),
        frequencyKhz: z.number().optional().describe(`SWD/JTAG frequency in kHz (default: ${deps.config.defaultFrequencyKhz})`),
        apId: z.number().optional().describe("Access port ID, for multi-core devices (default: 0)"),
        haltOnConnect: z.boolean().optional().describe("Keep the core halted after connecting (default: true)"),
      },
    },
    withErrorHandling(
      async (args: {
        elfPath: string;
        device?: string;
        interface?: "swd" | "jtag";
        serial?: string;
        frequencyKhz?: number;
        apId?: number;
        haltOnConnect?: boolean;
      }) => {
        const elfPath = resolveAllowedFilePath(deps.config.security, args.elfPath);
        const session = await deps.sessions.create({ ...args, elfPath });

        if (args.haltOnConnect === false) {
          // The target is halted by default on remote attach; explicitly resume if the caller
          // does not want to start in a halted state.
          await session.gdbMi.sendCommand("-exec-continue");
        }

        return session.toInfo();
      }
    )
  );

  server.registerTool(
    "debug_disconnect",
    {
      title: "Disconnect a debug session",
      description: "Cleanly tears down a debug session's gdb and ST-LINK_gdbserver child processes.",
      inputSchema: { sessionId: z.string() },
    },
    withErrorHandling(async (args: { sessionId: string }) => {
      await deps.sessions.destroy(args.sessionId);
      return { disconnected: args.sessionId };
    })
  );

  server.registerTool(
    "debug_session_status",
    {
      title: "Debug session status",
      description: "Reports the status of one debug session (by id), or lists all active sessions if id is omitted.",
      inputSchema: { sessionId: z.string().optional() },
    },
    withErrorHandling(async (args: { sessionId?: string }) => {
      if (args.sessionId) return deps.sessions.get(args.sessionId).toInfo();
      return { sessions: deps.sessions.list().map((s) => s.toInfo()) };
    })
  );
}
