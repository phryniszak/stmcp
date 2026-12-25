/** End-to-end smoke test against the real arm-none-eabi-gdb binary (no target/hardware needed —
 * -gdb-version and -data-evaluate-expression work standalone). Skips gracefully if the toolchain
 * isn't present in the current environment. */
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { GdbMiClient } from "../src/process/gdbMiClient.js";

const GDB_PATH = resolveConfig().tools.armGdb.path ?? "";
const hasGdb = GDB_PATH !== "";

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
  it.skip(`skipped — arm-none-eabi-gdb not found`, () => {});
});
