/** The real tool handlers and the real arm-none-eabi-gdb against a fake gdbserver: no hardware
 * needed. Skips if gdb isn't installed. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolveConfig, type Config } from "../src/config.js";
import { SessionManager } from "../src/session/sessionManager.js";
import { registerAllTools } from "../src/tools/index.js";

const FAKE_GDBSERVER = fileURLToPath(new URL("./fixtures/fake-gdbserver.mjs", import.meta.url));
const FAKE_CLI = fileURLToPath(new URL("./fixtures/fake-programmer-cli.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const base = resolveConfig();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The smallest file gdb accepts as an ARM executable: an ELF header and one program header. */
function minimalElf(): Buffer {
  const b = Buffer.alloc(84);
  b.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  b.writeUInt16LE(2, 16); // executable
  b.writeUInt16LE(40, 18); // ARM
  b.writeUInt32LE(1, 20);
  b.writeUInt32LE(0x08000000, 24);
  b.writeUInt32LE(52, 28); // program header offset
  b.writeUInt32LE(0x05000000, 36);
  b.writeUInt16LE(52, 40);
  b.writeUInt16LE(32, 42);
  b.writeUInt16LE(1, 44);
  b.writeUInt16LE(40, 46);
  return b;
}

describe.runIf(base.tools.armGdb.path)("tools against a fake target", () => {
  let dir: string;
  let logFile: string;
  let sessions: SessionManager;
  let client: Client;
  let sessionId: string;

  async function call(name: string, args: Record<string, unknown>) {
    const r = await client.callTool({ name, arguments: { sessionId, ...args } });
    const text = (r.content as Array<{ text: string }>)[0]!.text;
    return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text) };
  }
  const packets = (re: RegExp) => readFileSync(logFile, "utf8").split("\n").filter((l) => re.test(l));
  /** Memory writes that carry data (gdb first probes with an empty X packet). */
  const memoryWrites = () => packets(/^[MX]/).filter((l) => !/,0:/.test(l));

  async function connect(env: Record<string, string> = {}, security: Partial<Config["security"]> = {}) {
    Object.assign(process.env, env);
    const config: Config = {
      ...base,
      tools: { ...base.tools, gdbServer: { path: FAKE_GDBSERVER, source: "override" }, programmerCli: { path: FAKE_CLI, source: "override" } },
      security: { allowMemoryWrite: true, allowFlashAddressWrite: false, allowedFilePaths: [], maxFileSizeBytes: 1 << 24, ...security },
      flashRange: { start: 0x08000000, end: 0x08020000 },
      flashRegsRange: { start: 0x40022000, end: 0x40022400 },
    };
    sessions = new SessionManager(config);
    const server = new McpServer({ name: "test", version: "0" });
    registerAllTools(server, { config, sessions });
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await call("debug_connect", { elfPath: join(dir, "fw.elf") });
    expect(r.isError, r.text).toBe(false);
    sessionId = r.data.id;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "stmcp-fake-target-"));
    logFile = join(dir, "packets.log");
    writeFileSync(logFile, "");
    writeFileSync(join(dir, "fw.elf"), minimalElf());
    process.env.FAKE_GDBSERVER_LOG = logFile;
    sessionId = "";
  });

  afterEach(async () => {
    await sessions?.shutdownAll();
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_GDBSERVER_")) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  });

  describe("host command execution", () => {
    it("refuses line breaks in every string argument that reaches gdb", async () => {
      await connect();
      const inject = `0x20000000\n-interpreter-exec console "shell touch ${dir}/pwned"\n-gdb-version`;
      const results = [
        await call("evaluate_expression", { expression: inject }),
        await call("memory_read", { address: inject, length: 4 }),
        await call("memory_write", { address: inject, bytesHex: "00" }),
        await call("memory_write", { address: "0x20000000", bytesHex: inject }),
        await call("register_read", { registers: [inject] }),
        await call("register_write", { register: inject, value: "0" }),
        await call("register_write", { register: "r0", value: inject }),
        await call("breakpoint_set", { location: inject }),
        await call("breakpoint_set", { location: "*0x08000000", condition: inject }),
      ];
      expect(results.map((r) => r.isError)).toEqual(results.map(() => true));
      expect(existsSync(join(dir, "pwned"))).toBe(false);
    });

    it("refuses $_shell in expressions", async () => {
      await connect();
      const shell = `$_shell("touch ${dir}/pwned")`;
      const results = [
        await call("evaluate_expression", { expression: shell }),
        await call("evaluate_expression", { expression: `"${shell.replace(/"/g, '\\"')}"` }),
        await call("memory_read", { address: shell, length: 4 }),
        await call("memory_write", { address: shell, bytesHex: "00" }),
        await call("register_read", { registers: [`pc+${shell}`] }),
        await call("register_write", { register: "r0", value: shell }),
        await call("breakpoint_set", { location: "*0x08000000", condition: shell }),
      ];
      expect(results.map((r) => r.isError)).toEqual(results.map(() => true));
      expect(existsSync(join(dir, "pwned"))).toBe(false);
    });

    it("gives gdb no usable shell even if a command gets past the checks", async () => {
      await connect();
      const { gdbMi } = sessions.get(sessionId);
      await gdbMi.sendCommand(`-data-evaluate-expression "$_shell(\\"touch ${dir}/pwned\\")"`).catch(() => {});
      await gdbMi.sendCommand(`-interpreter-exec console "shell touch ${dir}/pwned"`).catch(() => {});
      expect(existsSync(join(dir, "pwned"))).toBe(false);
    });
  });

  describe("flash write guard", () => {
    it("refuses flash and flash controller addresses however they are written", async () => {
      await connect();
      const addresses = [
        "0x08000100", " 0x08000100", "134217984", "&*(char*)0x08000100", "0x20000000-0x17ffff00", "0x07fffffe",
        "0x40022008", "0x40022000+0xc",
      ];
      for (const address of addresses) {
        const r = await call("memory_write", { address, bytesHex: "deadbeef" });
        expect(r.text, address).toMatch(/PERMISSION_DENIED/);
      }
      expect(memoryWrites()).toEqual([]);
    });

    it("refuses assignments through expressions", async () => {
      await connect();
      const assign = "*(int*)0x08000100=0x1234";
      expect((await call("evaluate_expression", { expression: assign })).isError).toBe(true);
      expect((await call("evaluate_expression", { expression: "$r0=1" })).isError).toBe(true);
      expect((await call("memory_read", { address: assign, length: 4 })).isError).toBe(true);
      expect((await call("memory_write", { address: `(${assign},0x20000000)`, bytesHex: "00" })).isError).toBe(true);
      expect((await call("register_write", { register: "r0", value: assign })).isError).toBe(true);
      expect(memoryWrites()).toEqual([]);
      expect(packets(/^[GP]/)).toEqual([]);
    });

    it("still writes RAM, peripherals and registers, and locks writes again afterwards", async () => {
      await connect();
      expect((await call("memory_write", { address: "0x20000000 + 16", bytesHex: "0x01020304" })).data).toMatchObject({
        bytesWritten: 4,
        addressResolved: "0x20000010",
      });
      expect((await call("memory_write", { address: "0x40012c34", bytesHex: "00000000" })).isError).toBe(false);
      expect(memoryWrites().map((l) => l.split(":")[0])).toEqual(["X20000010,4", "X40012c34,4"]);

      expect((await call("register_write", { register: "r0", value: "42" })).isError).toBe(false);
      expect(packets(/^(P0=2a000000|G)/)).toHaveLength(1);
      expect((await call("evaluate_expression", { expression: "*(int*)0x20000000=1" })).isError).toBe(true);
      expect(memoryWrites()).toHaveLength(2);
    });

    it("writes flash addresses only with STMCP_ALLOW_FLASH_ADDRESS_WRITE", async () => {
      await connect({}, { allowFlashAddressWrite: true });
      expect((await call("memory_write", { address: "134217984", bytesHex: "00" })).isError).toBe(false);
      expect(memoryWrites()).toHaveLength(1);
    });

    it("refuses bytesHex that is not whole hex bytes", async () => {
      await connect();
      for (const bytesHex of ["", "abc", "zz", "ff 100000"]) {
        expect((await call("memory_write", { address: "0x20000000", bytesHex })).text, bytesHex).toMatch(/INVALID_PARAMS/);
      }
    });
  });

  describe("debug_halt", () => {
    it("halts a running target", async () => {
      await connect();
      expect((await call("debug_run", { waitForStopMs: 200 })).data.status).toBe("running");
      const r = await call("debug_halt", {});
      expect(r.data).toMatchObject({ status: "stopped", reason: "signal-received" });
      expect(packets(/^INTERRUPT$/)).toHaveLength(1);
    });

    it("answers at once if the target is already halted", async () => {
      await connect();
      const t0 = Date.now();
      expect((await call("debug_halt", {})).data).toMatchObject({ status: "stopped", note: "target was already halted" });
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(packets(/^INTERRUPT$/)).toEqual([]);
    });

    it("reports TIMEOUT, not 'stopped', if the target doesn't stop", async () => {
      await connect({ FAKE_GDBSERVER_IGNORE_HALT: "1" });
      await call("debug_run", { waitForStopMs: 100 });
      expect((await call("debug_halt", {})).text).toMatch(/TIMEOUT/);
    }, 15000);

    it("doesn't miss a stop that comes right after resuming", async () => {
      await connect({ FAKE_GDBSERVER_STOP_AT_ONCE: "1" });
      for (let i = 0; i < 10; i++) expect((await call("debug_run", { waitForStopMs: 1000 })).data.status).toBe("stopped");
    }, 15000);
  });

  describe("flash_standalone", () => {
    const cliCalls = () => packets(/^CLI /).map((l) => JSON.parse(l.slice(4)) as string[]);
    beforeEach(async () => {
      await connect();
      await call("debug_disconnect", {});
    });

    it("refuses an address or serial that could be another option", async () => {
      copyFileSync(join(dir, "fw.elf"), join(dir, "fw.bin"));
      for (const args of [{ address: "-rdu" }, { address: "134217728" }, { serial: "1 mode=UR" }, { frequencyKhz: -1 }]) {
        expect((await flashFile("fw.bin", args)).isError, JSON.stringify(args)).toBe(true);
      }
      expect(cliCalls()).toEqual([]);
    });

    it("passes the address only for raw binaries", async () => {
      copyFileSync(join(dir, "fw.elf"), join(dir, "fw.bin"));
      await flashFile("fw.bin", { address: "0x08004000" });
      await flashFile("fw.elf", { address: "0x08004000" });
      expect(cliCalls().map((c) => c.includes("0x08004000"))).toEqual([true, false]);
    });

    it("refuses files that are not firmware", async () => {
      writeFileSync(join(dir, "secret.txt"), "x");
      expect((await flashFile("secret.txt")).text).toMatch(/not a firmware file/);
      expect(cliCalls()).toEqual([]);
    });

    it("starts the firmware by reset, and with --start only if there is none", async () => {
      await flashFile("fw.elf");
      await flashFile("fw.elf", { reset: "none" });
      await flashFile("fw.elf", { reset: "none", run: false });
      expect(cliCalls().map((c) => c.filter((a) => /^--start$|rst$/i.test(a)))).toEqual([["-hardRst"], ["--start"], []]);
    });

    it("takes errors from the output, not from the file name", async () => {
      copyFileSync(join(dir, "fw.elf"), join(dir, "error_handler.elf"));
      expect((await flashFile("error_handler.elf")).isError).toBe(false);
      process.env.FAKE_GDBSERVER_CLI_ERROR = "1";
      expect((await flashFile("fw.elf")).text).toMatch(/TARGET_ERROR/);
    });

    const flashFile = (name: string, args: Record<string, unknown> = {}) => call("flash_standalone", { file: join(dir, name), ...args });
  });

  describe("sessions", () => {
    it("keeps the limit when two connects come at once", async () => {
      await connect();
      await call("debug_disconnect", {});
      const elfPath = join(dir, "fw.elf");
      const results = await Promise.all([call("debug_connect", { elfPath }), call("debug_connect", { elfPath })]);
      expect(results.map((r) => r.isError).sort()).toEqual([false, true]);
      expect(results.find((r) => r.isError)!.text).toMatch(/SESSION_LIMIT_EXCEEDED/);
    });

    it("passes attach on to the gdbserver, and only when asked", async () => {
      await connect();
      await call("debug_disconnect", {});
      const r = await call("debug_connect", { elfPath: join(dir, "fw.elf"), attach: true });
      expect(r.isError, r.text).toBe(false);
      const args = packets(/^SERVER-ARGS /).map((l) => JSON.parse(l.slice(12)) as string[]);
      expect(args.map((a) => a.includes("-g"))).toEqual([false, true]);
    });

    it("frees the place again when connecting fails", async () => {
      await connect();
      await call("debug_disconnect", {});
      writeFileSync(join(dir, "bad.elf"), "\x7fELF broken");
      expect((await call("debug_connect", { elfPath: join(dir, "bad.elf") })).isError).toBe(true);
      expect((await call("debug_connect", { elfPath: join(dir, "fw.elf") })).isError).toBe(false);
    });

    it.each([["after connecting", true], ["while connecting", false]])(
      "ends the server and its child processes when the client is gone, %s",
      async (_when, waitForConnect) => {
        const server = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
          cwd: ROOT,
          env: { ...process.env, STMCP_GDBSERVER_PATH: FAKE_GDBSERVER, STMCP_PROGRAMMER_CLI_PATH: FAKE_CLI, STMCP_LOG_LEVEL: "error" },
          stdio: ["pipe", "pipe", "ignore"],
        });
        const exited = new Promise((resolve) => server.once("exit", resolve));
        let output = "";
        server.stdout.on("data", (d) => (output += d));
        const send = (m: object) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
        try {
          send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/call", params: { name: "debug_connect", arguments: { elfPath: join(dir, "fw.elf") } } });
          await vi.waitFor(() => expect(packets(/^SERVER-PID /)).toHaveLength(1), { timeout: 8000 });
          if (waitForConnect) await vi.waitFor(() => expect(output).toMatch(/"id":2/), { timeout: 8000 });
          server.stdin.end(); // what the server sees when the client crashes
          await exited;
          const pid = Number(packets(/^SERVER-PID /)[0]!.split(" ")[1]);
          await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2000 });
        } finally {
          server.kill("SIGKILL");
        }
      },
      20000
    );
  });

  it("marks every tool as read-only or not, so clients know when to ask", async () => {
    await connect();
    const { tools } = await client.listTools();
    expect(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort()).toEqual([
      "breakpoint_list", "debug_session_status", "evaluate_expression", "list_probes", "memory_read", "read_fault_registers", "register_read",
    ]);
    expect(tools.filter((t) => t.annotations?.readOnlyHint === undefined)).toEqual([]);
    expect(tools.find((t) => t.name === "debug_connect")!.description).toMatch(/RESETS and halts the CPU/);
  });

  it("evaluates expressions with spaces and strings", async () => {
    await connect();
    expect((await call("evaluate_expression", { expression: "1 + 1" })).data.value).toBe("2");
    expect((await call("evaluate_expression", { expression: 'sizeof("a\\\\b")' })).data.value).toBe("4");
  });
});
