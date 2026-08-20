/** End-to-end smoke test against the real arm-none-eabi-gdb binary (no target/hardware needed —
 * -gdb-version and -data-evaluate-expression work standalone). Skips gracefully if the toolchain
 * isn't present in the current environment. */
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { GdbMiClient } from "../src/process/gdbMiClient.js";

const GDB_PATH = process.env.STMCP_ARM_GDB_PATH ?? "/home/pawel/st/stm32cubeclt_1.22.0/GNU-tools-for-STM32/bin/arm-none-eabi-gdb";
const hasGdb = existsSync(GDB_PATH);

describe.runIf(hasGdb)("GdbMiClient — real arm-none-eabi-gdb smoke test", () => {
  it("starts, evaluates an expression, reports an error, and exits cleanly", async () => {
    const client = new GdbMiClient({ gdbPath: GDB_PATH });
    await client.start();

    const evalResult = await client.sendCommand("-data-evaluate-expression 1+1");
    expect(evalResult.value).toBe("2");

    await expect(client.sendCommand("-break-insert nonexistent_symbol_xyz")).rejects.toMatchObject({
      code: "TARGET_ERROR",
    });

    await client.stop();
  }, 20000);
});

describe.skipIf(hasGdb)("GdbMiClient smoke test", () => {
  it.skip(`skipped — arm-none-eabi-gdb not found at ${GDB_PATH}`, () => {});
});
