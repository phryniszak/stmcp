import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withErrorHandling } from "../errors.js";
import { ensureElfFile, resolveAllowedFilePath } from "./guards.js";
import { AFFECTS_TARGET, READ_ONLY, frequencySchema, serialSchema } from "./common.js";
import type { ToolDeps } from "./context.js";

export function registerSessionTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "debug_connect",
    {
      title: "Connect a debug session",
      annotations: AFFECTS_TARGET,
      description:
        "Starts a debug session: spawns ST-LINK_gdbserver and arm-none-eabi-gdb (MI2), loads ELF symbols, and connects via `target extended-remote`. " +
        "RESETS and halts the CPU: a board that drives a motor or holds a load lets go of it, and the firmware loses its state. " +
        "With attach: true there is no reset, but the CPU still halts, so its control loops stop. " +
        "Ask the user first if that could be unsafe.",
      inputSchema: {
        elfPath: z.string().describe("Path to the .elf file with debug symbols to load"),
        device: z.string().optional().describe(`MCU device, only shown in the session status (default: ${deps.config.defaultDevice})`),
        interface: z.enum(["swd", "jtag"]).optional().describe(`default: ${deps.config.defaultInterface}`),
        serial: serialSchema.optional().describe("ST-LINK serial number; omit to auto-select if exactly one probe is attached"),
        frequencyKhz: frequencySchema.optional().describe(`SWD/JTAG frequency in kHz (default: ${deps.config.defaultFrequencyKhz})`),
        apId: z.number().int().nonnegative().optional().describe("Access port ID, for multi-core devices (default: 0)"),
        attach: z
          .boolean()
          .optional()
          .describe("Connect to the running program without a reset, keeping its state (default: false). The ELF must match the flashed firmware."),
        haltOnConnect: z.boolean().optional().describe("Keep the core halted after connecting (default: true). With false the firmware continues at once."),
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
        attach?: boolean;
        haltOnConnect?: boolean;
      }) => {
        const elfPath = resolveAllowedFilePath(deps.config.security, args.elfPath);
        ensureElfFile(elfPath);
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
      annotations: AFFECTS_TARGET,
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
      annotations: READ_ONLY,
      description: "Reports the status of one debug session (by id), or lists all active sessions if id is omitted.",
      inputSchema: { sessionId: z.string().optional() },
    },
    withErrorHandling(async (args: { sessionId?: string }) => {
      if (args.sessionId) return deps.sessions.get(args.sessionId).toInfo();
      return { sessions: deps.sessions.list().map((s) => s.toInfo()) };
    })
  );
}
