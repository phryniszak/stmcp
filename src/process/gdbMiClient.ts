/** Spawns and owns a single arm-none-eabi-gdb child process talking GDB/MI2.
 *
 * MI exec commands (-exec-run, -exec-continue, -exec-next, ...) only return an immediate
 * "^running" acknowledgment; the actual halt (and why) arrives later as an untoken'd "*stopped"
 * async record. Callers therefore: sendCommand(execCmd) to get the ack, then waitForStopped()
 * to get the actual stop reason — racing a timeout, since "still running" is not an error.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { StmcpError } from "../errors.js";
import { log } from "../logging.js";
import { parseMiLine } from "./miParser.js";
import type { MiResult, StopEvent } from "../types.js";

export interface GdbMiClientOptions {
  gdbPath: string;
  commandTimeoutMs?: number;
}

interface PendingCommand {
  resolve: (result: MiResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cmd: string;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15000;

/** gdb starts $SHELL for its `shell` command and the $_shell() function. Nothing here needs either,
 * so gdb gets a path that does not exist. */
const NO_SHELL = "/nonexistent/stmcp-no-shell";

export type WriteAccess = "memory" | "registers";

export class GdbMiClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private nextToken = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly opts: GdbMiClientOptions;
  private readonly consoleBuffer: string[] = [];
  private targetRunning = false;

  constructor(opts: GdbMiClientOptions) {
    super();
    this.opts = opts;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  /** True between gdb's *running and *stopped records. */
  get isRunning(): boolean {
    return this.targetRunning;
  }

  async start(): Promise<void> {
    log.info("spawning arm-none-eabi-gdb", { path: this.opts.gdbPath });
    const proc = spawn(this.opts.gdbPath, ["--nx", "-q", "--interpreter=mi2"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SHELL: NO_SHELL },
    });
    this.proc = proc;

    createInterface({ input: proc.stdout }).on("line", (line) => this.onLine(line));
    createInterface({ input: proc.stderr }).on("line", (line) => log.debug("gdb stderr", { line }));

    proc.on("error", (err) => {
      this.rejectAllPending(new StmcpError("INTERNAL", `failed to spawn arm-none-eabi-gdb: ${err.message}`));
    });
    proc.on("exit", (code, signal) => {
      this.rejectAllPending(
        new StmcpError("DISCONNECTED", `arm-none-eabi-gdb exited (code=${code}, signal=${signal})`)
      );
      this.emit("exit", { code, signal });
    });

    // -gdb-version is a readiness sentinel: it always succeeds with no live target, so a clean
    // ^done here proves the MI channel is up and parsing correctly.
    await this.sendCommand("-gdb-version");
    await this.sendCommand("-gdb-set pagination off");
    await this.sendCommand("-gdb-set confirm off");
    // Without async mode gdb reads no commands while the target runs, so -exec-interrupt never
    // reaches it. Must be set before connecting.
    await this.sendCommand("-gdb-set mi-async on");
    // Expressions can assign ("*(int*)0x08000000=0"). gdb itself refuses all writes except those
    // sent through sendWriteCommand().
    await this.sendCommand("-gdb-set may-write-memory off");
    await this.sendCommand("-gdb-set may-write-registers off");
  }

  private rejectAllPending(err: Error): void {
    for (const [token, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(token);
    }
  }

  sendCommand(cmd: string, opts: { timeoutMs?: number } = {}): Promise<MiResult> {
    const proc = this.proc;
    if (!proc || proc.stdin.destroyed) {
      return Promise.reject(new StmcpError("DISCONNECTED", "gdb process is not running"));
    }
    // A line break would end this command and start a second one of the caller's choice.
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(cmd)) {
      return Promise.reject(new StmcpError("INVALID_PARAMS", "line breaks and other control characters are not allowed in arguments"));
    }
    const timeoutMs = opts.timeoutMs ?? this.opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const token = this.nextToken++;

    return new Promise<MiResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(token);
        reject(new StmcpError("TIMEOUT", `gdb command timed out after ${timeoutMs}ms: ${cmd}`));
      }, timeoutMs);
      this.pending.set(token, { resolve, reject, timer, cmd });
      log.debug("gdb >>", { token, cmd });
      proc.stdin.write(`${token}${cmd}\n`);
    });
  }

  /** Runs one command with write access to target memory and/or registers. The commands are written
   * to gdb in one go, so no other call can run between switching access on and off. */
  async sendWriteCommand(cmd: string, access: WriteAccess[], opts: { timeoutMs?: number } = {}): Promise<MiResult> {
    const switchAccess = (state: "on" | "off") => access.map((a) => this.sendCommand(`-gdb-set may-write-${a} ${state}`, opts));
    const on = switchAccess("on");
    const command = this.sendCommand(cmd, opts);
    const off = switchAccess("off");
    const [result, ...switches] = await Promise.allSettled([command, ...on, ...off]);
    if (result.status === "rejected") throw result.reason;
    for (const s of switches) if (s.status === "rejected") throw s.reason;
    return result.value;
  }

  /** Waits for the next *stopped async record, or resolves null if none arrives within timeoutMs
   * (a still-running target is not an error condition). */
  waitForStopped(timeoutMs = 30000): Promise<StopEvent | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off("stopped", onStopped);
        resolve(null);
      }, timeoutMs);
      const onStopped = (ev: StopEvent) => {
        clearTimeout(timer);
        resolve(ev);
      };
      this.once("stopped", onStopped);
    });
  }

  /** Returns recent console-stream output text (e.g. for surfacing gdb's own diagnostics). */
  getRecentConsoleOutput(): string {
    return this.consoleBuffer.join("");
  }

  private onLine(line: string): void {
    const rec = parseMiLine(line);
    log.debug("gdb <<", { line });

    switch (rec.kind) {
      case "result": {
        if (rec.token !== null && this.pending.has(rec.token)) {
          const p = this.pending.get(rec.token)!;
          clearTimeout(p.timer);
          this.pending.delete(rec.token);
          if (rec.cls === "error") {
            p.reject(new StmcpError("TARGET_ERROR", String(rec.results.msg ?? "gdb command failed"), { cmd: p.cmd }));
          } else {
            p.resolve(rec.results);
          }
        }
        break;
      }
      case "async": {
        if (rec.asyncKind === "exec" && rec.cls === "running") this.targetRunning = true;
        if (rec.asyncKind === "exec" && rec.cls === "stopped") {
          this.targetRunning = false;
          const ev: StopEvent = {
            reason: typeof rec.results.reason === "string" ? rec.results.reason : undefined,
            pc: extractPc(rec.results),
            frame: rec.results.frame as Record<string, unknown> | undefined,
            raw: rec.results,
          };
          this.emit("stopped", ev);
        } else if (rec.asyncKind === "exec") {
          this.emit(rec.cls, rec.results);
        } else if (rec.asyncKind === "notify") {
          this.emit("notify", { cls: rec.cls, results: rec.results });
        }
        break;
      }
      case "stream": {
        if (rec.streamKind === "console") {
          this.consoleBuffer.push(rec.text);
          if (this.consoleBuffer.length > 200) this.consoleBuffer.shift();
        }
        this.emit(rec.streamKind, rec.text);
        break;
      }
      case "prompt":
      case "other":
        break;
    }
  }

  /** Immediate, synchronous kill for process exit. Does nothing if it is gone already. */
  kill(): void {
    if (this.proc?.pid) this.proc.kill("SIGKILL");
  }

  /** Graceful shutdown: -gdb-exit, then SIGTERM/SIGKILL escalation. Idempotent. */
  async stop(graceMs = 3000): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

    try {
      await this.sendCommand("-gdb-exit", { timeoutMs: 2000 });
    } catch {
      // fall through to signal-based teardown regardless of why -gdb-exit didn't cleanly resolve
    }

    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      proc.once("exit", () => resolve());
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, graceMs);
      setTimeout(() => resolve(), graceMs + 2000);
    });
  }
}

function extractPc(results: Record<string, unknown>): string | undefined {
  const frame = results.frame as Record<string, unknown> | undefined;
  if (frame && typeof frame.addr === "string") return frame.addr;
  return undefined;
}
