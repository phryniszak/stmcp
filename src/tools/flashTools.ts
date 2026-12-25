import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StmcpError, withErrorHandling } from "../errors.js";
import { requireToolPath } from "../config.js";
import { flash } from "../process/programmerCli.js";
import { ensureFirmwareFile, isRawBinary, resolveAllowedFilePath } from "./guards.js";
import { AFFECTS_TARGET, frequencySchema, serialSchema } from "./common.js";
import type { ToolDeps } from "./context.js";

export function registerFlashTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "flash_standalone",
    {
      title: "Flash firmware (standalone)",
      annotations: AFFECTS_TARGET,
      description:
        "One-shot flash via STM32_Programmer_CLI — no debug session required. Fails with DEVICE_BUSY if a debug " +
        "session is already open on the same probe (it holds exclusive USB access); disconnect first, or use " +
        "flash_load_in_session instead.",
      inputSchema: {
        file: z.string().describe("Path to the .elf/.bin/.hex file to program"),
        address: z
          .string()
          .regex(/^0x[0-9a-f]{1,8}$/i, "must be a hex address such as 0x08000000")
          .optional()
          .describe("Flash address for raw .bin files, e.g. 0x08000000 (ignored for other files, which contain their addresses)"),
        serial: serialSchema.optional(),
        frequencyKhz: frequencySchema.optional(),
        reset: z.enum(["hard", "soft", "none"]).optional().describe("default: hard. The firmware starts after a hard or soft reset."),
        run: z.boolean().optional().describe("With reset 'none': start the firmware after programming (default: true)"),
        verify: z.boolean().optional().describe("Verify after download (default: true)"),
      },
    },
    withErrorHandling(
      async (args: {
        file: string;
        address?: string;
        serial?: string;
        frequencyKhz?: number;
        reset?: "hard" | "soft" | "none";
        run?: boolean;
        verify?: boolean;
      }) => {
        if (deps.sessions.isConnecting) {
          throw new StmcpError("DEVICE_BUSY", "a debug session is being opened; try again when debug_connect has finished");
        }
        const busy = deps.sessions.findSessionForSerial(args.serial);
        if (busy) {
          throw new StmcpError(
            "DEVICE_BUSY",
            `debug session ${busy.id} is already connected to this probe and holds exclusive USB access. ` +
              "Call debug_disconnect first, or use flash_load_in_session on that session instead.",
            { sessionId: busy.id }
          );
        }

        const file = resolveAllowedFilePath(deps.config.security, args.file);
        ensureFirmwareFile(file);
        const cliPath = requireToolPath(deps.config.tools.programmerCli, "STM32_Programmer_CLI");
        const result = await flash(cliPath, {
          file,
          address: isRawBinary(file) ? args.address : undefined,
          serial: args.serial ?? deps.config.defaultSerial,
          frequencyKhz: args.frequencyKhz ?? deps.config.defaultFrequencyKhz,
          reset: args.reset ?? "hard",
          run: args.run !== false,
          verify: args.verify !== false,
        });
        return { flashed: file, output: result.stdout };
      }
    )
  );

  server.registerTool(
    "flash_load_in_session",
    {
      title: "Reflash firmware within a debug session",
      annotations: AFFECTS_TARGET,
      description:
        "Reflashes the currently loaded ELF via gdb's `load` (MI: -target-download) inside an already-open " +
        "debug session. No USB conflict — ST-LINK_gdbserver retains ownership of the probe throughout.",
      inputSchema: {
        sessionId: z.string(),
        resetAfter: z.boolean().optional().describe("Issue a target reset after loading (default: true)"),
        runToMain: z.boolean().optional().describe("Set a temporary breakpoint at main and run to it after loading (default: false)"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; resetAfter?: boolean; runToMain?: boolean }) => {
      const session = deps.sessions.get(args.sessionId);
      const loadResult = await session.gdbMi.sendWriteCommand("-target-download", ["memory", "registers"], { timeoutMs: 60000 });
      session.touch();

      if (args.resetAfter !== false) {
        try {
          await session.gdbMi.sendCommand('-interpreter-exec console "monitor reset"');
        } catch (err) {
          // Not every gdbserver exposes a "reset" monitor command — surface as a soft warning
          // rather than failing the whole reflash, since the load itself already succeeded.
          return { loaded: true, resetWarning: String(err) };
        }
      }

      if (args.runToMain) {
        await session.gdbMi.sendCommand("-break-insert -t main");
        await session.gdbMi.sendCommand("-exec-continue");
        const stop = await session.gdbMi.waitForStopped(10000);
        return { loaded: true, stop };
      }

      return { loaded: true, result: loadResult };
    })
  );
}
