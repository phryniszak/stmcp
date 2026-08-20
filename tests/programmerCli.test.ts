import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { parseProbeList, listProbes, stripAnsi } from "../src/process/programmerCli.js";

// Real (ANSI-colored) --list output captured live in this session with one ST-LINK-V3SET attached.
const REAL_LIST_OUTPUT_ONE_PROBE = `\x1b[36m\x1b[01m      -------------------------------------------------------------------
\x1b[39;49m\x1b[0m\x1b[36m\x1b[01m                        STM32CubeProgrammer v2.23.0
\x1b[39;49m\x1b[0m\x1b[36m\x1b[01m      -------------------------------------------------------------------

\x1b[39;49m\x1b[0m\x1b[00;32m=====  DFU Interface   =====
\x1b[39;49m\x1b[0m\x1b[39;49m
\x1b[39;49m\x1b[0m\x1b[90mNo STM32 device in DFU mode connected
\x1b[39;49m\x1b[0m\x1b[39;49m
\x1b[39;49m\x1b[0m\x1b[00;32m===== J-Link Interface =====
\x1b[39;49m\x1b[0m\x1b[90mNo J-Link/flasher probe detected.
\x1b[39;49m\x1b[0m\x1b[00;32m===== STLink Interface =====
\x1b[39;49m\x1b[0m\x1b[39;49m
-------- Connected ST-LINK Probes List --------
\x1b[39;49m\x1b[0m\x1b[39;49m
ST-Link Probe 0 :
\x1b[39;49m\x1b[0m\x1b[90m   ST-LINK SN  : 003D003B3137510939383538
\x1b[39;49m\x1b[0m\x1b[90m   ST-LINK FW  : V3J16M9B5S1
\x1b[39;49m\x1b[0m\x1b[90m   Access Port Number  : 0
\x1b[39;49m\x1b[0m\x1b[90m   Board Name  : STLINK-V3SET
\x1b[39;49m\x1b[0m\x1b[39;49m-----------------------------------------------

\x1b[39;49m\x1b[0m\x1b[00;32m=====  UART Interface  =====
\x1b[39;49m\x1b[0m\x1b[39;49m
Total number of serial ports available: 34
`;

const NO_PROBE_OUTPUT = `\x1b[00;32m===== J-Link Interface =====
No J-Link/flasher probe detected.
\x1b[00;32m===== STLink Interface =====

-------- Connected ST-LINK Probes List --------

No ST-Link detected!

\x1b[00;32m=====  UART Interface  =====
`;

describe("stripAnsi / parseProbeList against real captured output", () => {
  it("strips ANSI escape codes", () => {
    expect(stripAnsi("\x1b[36mhello\x1b[0m")).toBe("hello");
  });

  it("parses one connected probe from real captured output", () => {
    const probes = parseProbeList(REAL_LIST_OUTPUT_ONE_PROBE);
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({
      serial: "003D003B3137510939383538",
      firmwareVersion: "V3J16M9B5S1",
      board: "STLINK-V3SET",
    });
  });

  it("returns an empty array (not an error) when no probe is detected", () => {
    const probes = parseProbeList(NO_PROBE_OUTPUT);
    expect(probes).toEqual([]);
  });
});

const PROGRAMMER_CLI_PATH =
  process.env.STMCP_PROGRAMMER_CLI_PATH ??
  "/home/pawel/st/stm32cubeclt_1.22.0/STM32CubeProgrammer/bin/STM32_Programmer_CLI";
const hasCli = existsSync(PROGRAMMER_CLI_PATH);

describe.runIf(hasCli)("listProbes — real STM32_Programmer_CLI invocation", () => {
  it("runs --list against the real CLI and returns a well-formed (possibly empty) array", async () => {
    const probes = await listProbes(PROGRAMMER_CLI_PATH);
    expect(Array.isArray(probes)).toBe(true);
    for (const p of probes) {
      expect(typeof p.serial).toBe("string");
      expect(p.serial.length).toBeGreaterThan(0);
    }
  }, 30000);
});
