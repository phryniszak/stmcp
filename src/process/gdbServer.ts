/** Spawns and owns a single ST-LINK_gdbserver child process for one debug session.
 *
 * Confirmed invocation shape (from ST's own --help, UM2576, and the user's proven-working
 * .vscode/launch.json which uses serverArgs ["-m","0","-t"]):
 *   ST-LINK_gdbserver -p <port> -e -cp <STM32CubeProgrammer bin dir> -m <apId> -t -d [-i <serial>] [--frequency <khz>]
 *
 * Readiness is detected by watching stdout for "Waiting for debugger connection..." — this exact
 * string is documented in --help and is also cortex-debug's own "serverStarted" regex in this
 * project's launch.json.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { StmcpError } from "../errors.js";
import { log } from "../logging.js";

export interface GdbServerOptions {
  gdbServerPath: string;
  programmerCliDir: string;
  port: number;
  serial?: string;
  frequencyKhz?: number;
  apId?: number;
  interfaceMode?: "swd" | "jtag";
  /** -g: don't reset the target when connecting. */
  attach?: boolean;
  readyTimeoutMs?: number;
  logFile?: string;
  logLevel?: number;
}

const READY_RE = /Waiting for debugger connection/i;
const MAX_BUFFERED_LINES = 50;

export class GdbServerProcess {
  private proc: ChildProcessByStdio<null, Readable, Readable> | undefined;
  private readonly recentLines: string[] = [];
  readonly port: number;
  private readonly opts: GdbServerOptions;

  constructor(opts: GdbServerOptions) {
    this.opts = opts;
    this.port = opts.port;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  private pushLine(line: string): void {
    this.recentLines.push(line);
    if (this.recentLines.length > MAX_BUFFERED_LINES) this.recentLines.shift();
  }

  private buildArgs(): string[] {
    const o = this.opts;
    const args = ["-p", String(o.port), "-e", "-cp", o.programmerCliDir, "-m", String(o.apId ?? 0), "-t"];
    if ((o.interfaceMode ?? "swd") === "swd") args.push("-d");
    if (o.attach) args.push("-g");
    if (o.serial) args.push("-i", o.serial);
    if (o.frequencyKhz) args.push("--frequency", String(o.frequencyKhz));
    if (o.logFile) args.push("-f", o.logFile);
    if (o.logLevel !== undefined) args.push("-l", String(o.logLevel));
    return args;
  }

  async start(): Promise<void> {
    const args = this.buildArgs();
    log.info("spawning ST-LINK_gdbserver", { path: this.opts.gdbServerPath, args });

    const proc = spawn(this.opts.gdbServerPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = proc;

    const readyTimeoutMs = this.opts.readyTimeoutMs ?? 8000;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const timer = setTimeout(() => {
        settleReject(
          new StmcpError("TIMEOUT", `ST-LINK_gdbserver did not become ready within ${readyTimeoutMs}ms`, {
            recentOutput: this.recentLines.join("\n"),
          })
        );
      }, readyTimeoutMs);

      const onLine = (line: string) => {
        this.pushLine(line);
        log.debug("gdbserver", { line });
        if (READY_RE.test(line)) settleResolve();
      };

      createInterface({ input: proc.stdout }).on("line", onLine);
      createInterface({ input: proc.stderr }).on("line", onLine);

      proc.on("error", (err) => {
        settleReject(new StmcpError("INTERNAL", `failed to spawn ST-LINK_gdbserver: ${err.message}`));
      });

      proc.on("exit", (code, signal) => {
        if (!settled) {
          settleReject(
            new StmcpError(
              "TARGET_ERROR",
              `ST-LINK_gdbserver exited before becoming ready (code=${code}, signal=${signal})`,
              { recentOutput: this.recentLines.join("\n") }
            )
          );
        }
      });
    });
  }

  /** Immediate, synchronous kill for process exit. Does nothing if it is gone already. */
  kill(): void {
    if (this.proc?.pid) this.proc.kill("SIGKILL");
  }

  /** Escalating shutdown: SIGTERM, then SIGKILL after a grace period. Idempotent. */
  async stop(graceMs = 3000): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      const onExit = () => resolve();
      proc.once("exit", onExit);
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, graceMs);
      // Absolute safety net in case the process never emits 'exit'.
      setTimeout(() => resolve(), graceMs + 2000);
    });
  }

  getRecentOutput(): string {
    return this.recentLines.join("\n");
  }
}
