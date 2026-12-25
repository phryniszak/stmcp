import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StmcpError, withErrorHandling } from "../errors.js";
import { ensureSafeExpression } from "./guards.js";
import { toHex } from "../util.js";
import { AFFECTS_TARGET, READ_ONLY } from "./common.js";
import type { ToolDeps } from "./context.js";
import type { DebugSession } from "../session/debugSession.js";

/** Interprets a gdb -data-read-memory-bytes "contents" hex string (bytes in memory order, i.e.
 * little-endian on Cortex-M) as an unsigned 32-bit integer. */
function leHexToUint32(hex: string): number {
  let value = 0;
  for (let i = Math.min(hex.length, 8) - 2; i >= 0; i -= 2) {
    value = (value << 8) | parseInt(hex.slice(i, i + 2), 16);
  }
  return value >>> 0;
}

function decodeBits(value: number, table: Record<number, string>): string[] {
  const flags: string[] = [];
  for (const [bit, name] of Object.entries(table)) {
    if ((value >>> Number(bit)) & 1) flags.push(name);
  }
  return flags;
}

function ensureRegisterName(name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new StmcpError("INVALID_PARAMS", `not a register name: ${name}`);
}

async function readMemU32(session: DebugSession, address: number): Promise<number> {
  const result = await session.gdbMi.sendCommand(`-data-read-memory-bytes ${toHex(address)} 4`);
  const memory = (result.memory as Array<Record<string, unknown>> | undefined)?.[0];
  return leHexToUint32(String(memory?.contents ?? "00000000"));
}

const DEFAULT_CORE_REGISTERS = [
  "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7",
  "r8", "r9", "r10", "r11", "r12", "sp", "lr", "pc", "xpsr",
];

// Cortex-M System Control Block fault-related registers (fixed addresses on every Cortex-M).
const SCB = {
  CPUID: 0xe000ed00,
  ICSR: 0xe000ed04,
  SHCSR: 0xe000ed24,
  CFSR: 0xe000ed28,
  HFSR: 0xe000ed2c,
  MMFAR: 0xe000ed34,
  BFAR: 0xe000ed38,
};

const CFSR_BITS: Record<number, string> = {
  0: "IACCVIOL (MemManage: instruction access violation)",
  1: "DACCVIOL (MemManage: data access violation)",
  3: "MUNSTKERR (MemManage: fault unstacking exception)",
  4: "MSTKERR (MemManage: fault stacking exception)",
  5: "MLSPERR (MemManage: fault during FP lazy state preservation)",
  7: "MMARVALID (MMFAR holds a valid address)",
  8: "IBUSERR (BusFault: instruction bus error)",
  9: "PRECISERR (BusFault: precise data bus error)",
  10: "IMPRECISERR (BusFault: imprecise data bus error)",
  11: "UNSTKERR (BusFault: fault unstacking exception)",
  12: "STKERR (BusFault: fault stacking exception)",
  13: "LSPERR (BusFault: fault during FP lazy state preservation)",
  15: "BFARVALID (BFAR holds a valid address)",
  16: "UNDEFINSTR (UsageFault: undefined instruction)",
  17: "INVSTATE (UsageFault: invalid EPSR/state)",
  18: "INVPC (UsageFault: invalid PC load by EXC_RETURN)",
  19: "NOCPU (UsageFault: no coprocessor)",
  24: "UNALIGNED (UsageFault: unaligned access)",
  25: "DIVBYZERO (UsageFault: divide by zero)",
};

const HFSR_BITS: Record<number, string> = {
  1: "VECTTBL (fault reading the vector table)",
  30: "FORCED (a configurable fault was escalated to HardFault)",
  31: "DEBUGEVT (debug event)",
};

export function registerRegisterTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "register_read",
    {
      title: "Read core registers",
      annotations: READ_ONLY,
      description: "Reads named core registers (default: all general-purpose + sp/lr/pc/xpsr) via gdb MI.",
      inputSchema: {
        sessionId: z.string(),
        registers: z.array(z.string()).optional().describe("Register names, e.g. ['pc','sp','r0']. Default: all core registers."),
      },
    },
    withErrorHandling(async (args: { sessionId: string; registers?: string[] }) => {
      const session = deps.sessions.get(args.sessionId);
      const wanted = args.registers && args.registers.length > 0 ? args.registers : DEFAULT_CORE_REGISTERS;
      const values: Record<string, string> = {};
      wanted.forEach(ensureRegisterName);
      for (const reg of wanted) {
        const result = await session.gdbMi.sendCommand(`-data-evaluate-expression $${reg}`);
        values[reg] = String(result.value ?? "");
      }
      session.touch();
      return { registers: values };
    })
  );

  server.registerTool(
    "register_write",
    {
      title: "Write a core register",
      annotations: AFFECTS_TARGET,
      description: "Writes a value to a named core register via gdb's `-gdb-set $<register>=<value>`.",
      inputSchema: {
        sessionId: z.string(),
        register: z.string().describe("Register name, e.g. 'r0', 'pc', 'sp'"),
        value: z.string().describe("Value expression, e.g. '0x08000200' or '42'"),
      },
    },
    withErrorHandling(async (args: { sessionId: string; register: string; value: string }) => {
      const session = deps.sessions.get(args.sessionId);
      ensureRegisterName(args.register);
      ensureSafeExpression(args.value);
      await session.gdbMi.sendWriteCommand(`-gdb-set $${args.register}=${args.value}`, ["registers"]);
      session.touch();
      const result = await session.gdbMi.sendCommand(`-data-evaluate-expression $${args.register}`);
      return { register: args.register, value: result.value };
    })
  );

  server.registerTool(
    "read_fault_registers",
    {
      title: "Read Cortex-M fault registers",
      annotations: READ_ONLY,
      description:
        "One-call dump of Cortex-M SCB fault registers (CFSR/HFSR/MMFAR/BFAR/SHCSR/CPUID/ICSR) plus PC/SP/LR, " +
        "with CFSR/HFSR bits decoded to flag names. Raw evidence only — no root-cause interpretation.",
      inputSchema: { sessionId: z.string() },
    },
    withErrorHandling(async (args: { sessionId: string }) => {
      const session = deps.sessions.get(args.sessionId);

      const [cpuid, icsr, shcsr, cfsr, hfsr, mmfar, bfar] = await Promise.all([
        readMemU32(session, SCB.CPUID),
        readMemU32(session, SCB.ICSR),
        readMemU32(session, SCB.SHCSR),
        readMemU32(session, SCB.CFSR),
        readMemU32(session, SCB.HFSR),
        readMemU32(session, SCB.MMFAR),
        readMemU32(session, SCB.BFAR),
      ]);
      const pc = await session.gdbMi.sendCommand("-data-evaluate-expression $pc");
      const sp = await session.gdbMi.sendCommand("-data-evaluate-expression $sp");
      const lr = await session.gdbMi.sendCommand("-data-evaluate-expression $lr");
      session.touch();

      return {
        registers: {
          CPUID: toHex(cpuid),
          ICSR: toHex(icsr),
          SHCSR: toHex(shcsr),
          CFSR: toHex(cfsr),
          HFSR: toHex(hfsr),
          MMFAR: toHex(mmfar),
          BFAR: toHex(bfar),
        },
        cpu: { pc: pc.value, sp: sp.value, lr: lr.value },
        decoded: {
          cfsrFlags: decodeBits(cfsr, CFSR_BITS),
          hfsrFlags: decodeBits(hfsr, HFSR_BITS),
        },
      };
    })
  );
}
