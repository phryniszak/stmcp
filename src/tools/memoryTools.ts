import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StmcpError, withErrorHandling } from "../errors.js";
import { ensureMemoryWriteAllowed } from "./guards.js";
import { parseAddress, toHex } from "../util.js";
import type { ToolDeps } from "./context.js";

export function registerMemoryTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "memory_read",
    {
      title: "Read memory",
      description: "Reads raw bytes from target memory at an address or symbol-address expression (e.g. '&my_global').",
      inputSchema: {
        sessionId: z.string(),
        address: z.string().describe("Hex address (0x...) or a gdb expression evaluating to an address, e.g. '&my_global'"),
        length: z.number().int().positive(),
      },
    },
    withErrorHandling(async (args: { sessionId: string; address: string; length: number }) => {
      const session = deps.sessions.get(args.sessionId);
      const result = await session.gdbMi.sendCommand(`-data-read-memory-bytes ${args.address} ${args.length}`);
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
      description:
        "Writes raw bytes to target RAM/registers at an address. Blocked for addresses inside the flash window " +
        "(use flash_standalone / flash_load_in_session for flash) unless STMCP_ALLOW_FLASH_ADDRESS_WRITE is set.",
      inputSchema: {
        sessionId: z.string(),
        address: z.string().describe("Hex address (0x...) or a gdb expression evaluating to an address"),
        bytesHex: z.string().describe("Bytes to write, as a hex string, e.g. 'deadbeef'"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; address: string; bytesHex: string }) => {
      const session = deps.sessions.get(args.sessionId);
      const lengthBytes = Math.ceil(args.bytesHex.replace(/^0x/i, "").length / 2);
      const addrNumeric = args.address.toLowerCase().startsWith("0x") ? parseAddress(args.address) : undefined;
      if (addrNumeric !== undefined) {
        ensureMemoryWriteAllowed(deps.config.security, deps.config.flashRange, addrNumeric, lengthBytes);
      } else if (!deps.config.security.allowMemoryWrite) {
        throw new StmcpError("PERMISSION_DENIED", "memory writes are disabled. Set STMCP_ALLOW_MEMORY_WRITE=1 to allow them.");
      }

      const hex = args.bytesHex.replace(/^0x/i, "");
      await session.gdbMi.sendCommand(`-data-write-memory-bytes ${args.address} ${hex}`);
      session.touch();
      return { address: args.address, bytesWritten: lengthBytes, addressResolved: addrNumeric !== undefined ? toHex(addrNumeric) : undefined };
    })
  );
}
