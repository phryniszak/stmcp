import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StmcpError, withErrorHandling } from "../errors.js";
import { ensureMemoryWriteAllowed, ensureSafeExpression } from "./guards.js";
import { quoteMiArg, toHex } from "../util.js";
import { AFFECTS_TARGET, READ_ONLY } from "./common.js";
import type { ToolDeps } from "./context.js";
import type { DebugSession } from "../session/debugSession.js";

/** Lets gdb work out an address expression, so the guard checks the address that is really written. */
async function resolveAddress(session: DebugSession, address: string): Promise<number> {
  ensureSafeExpression(address);
  const result = await session.gdbMi.sendCommand(`-data-evaluate-expression ${quoteMiArg(`(unsigned long long)(${address})`)}`);
  const text = String(result.value ?? "");
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(n <= 0xffffffff)) {
    throw new StmcpError("INVALID_PARAMS", `not a 32-bit address: ${address}`, { value: text });
  }
  return n;
}

export function registerMemoryTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "memory_read",
    {
      title: "Read memory",
      annotations: READ_ONLY,
      description: "Reads raw bytes from target memory at an address or symbol-address expression (e.g. '&my_global').",
      inputSchema: {
        sessionId: z.string(),
        address: z.string().describe("Hex address (0x...) or a gdb expression evaluating to an address, e.g. '&my_global'"),
        length: z.number().int().positive(),
      },
    },
    withErrorHandling(async (args: { sessionId: string; address: string; length: number }) => {
      const session = deps.sessions.get(args.sessionId);
      ensureSafeExpression(args.address);
      const result = await session.gdbMi.sendCommand(`-data-read-memory-bytes ${quoteMiArg(args.address)} ${args.length}`);
      session.touch();
      const memory = (result.memory as Array<Record<string, unknown>> | undefined)?.[0];
      if (!memory) throw new StmcpError("TARGET_ERROR", "memory read returned no data", { address: args.address });
      return { address: memory.begin, length: args.length, bytesHex: memory.contents };
    })
  );

  server.registerTool(
    "memory_write",
    {
      title: "Write memory",
      annotations: AFFECTS_TARGET,
      description:
        "Writes raw bytes to target RAM/registers at an address. Blocked for flash and the flash controller registers " +
        "(use flash_standalone / flash_load_in_session for flash) unless STMCP_ALLOW_FLASH_ADDRESS_WRITE is set.",
      inputSchema: {
        sessionId: z.string(),
        address: z.string().describe("Hex address (0x...) or a gdb expression evaluating to an address"),
        bytesHex: z.string().describe("Bytes to write, as a hex string, e.g. 'deadbeef'"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; address: string; bytesHex: string }) => {
      const session = deps.sessions.get(args.sessionId);
      if (!deps.config.security.allowMemoryWrite) {
        throw new StmcpError("PERMISSION_DENIED", "memory writes are disabled. Set STMCP_ALLOW_MEMORY_WRITE=1 to allow them.");
      }
      const hex = args.bytesHex.replace(/^0x/i, "");
      if (!/^([0-9a-f]{2})+$/i.test(hex)) {
        throw new StmcpError("INVALID_PARAMS", "bytesHex must be whole bytes in hex, e.g. 'deadbeef'");
      }
      const lengthBytes = hex.length / 2;
      const addr = await resolveAddress(session, args.address);
      ensureMemoryWriteAllowed(deps.config.security, deps.config.flashRange, addr, lengthBytes, deps.config.flashRegsRange);

      // Write to the checked number, not to the expression.
      await session.gdbMi.sendWriteCommand(`-data-write-memory-bytes ${toHex(addr)} ${hex}`, ["memory"]);
      session.touch();
      return { address: args.address, bytesWritten: lengthBytes, addressResolved: toHex(addr) };
    })
  );
}
