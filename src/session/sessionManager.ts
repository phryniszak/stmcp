/** Owns every active DebugSession: creation (spawns the gdbServer+gdb pair), lookup, destruction,
 * and process-exit-safe shutdown. Enforces STMCP_MAX_SESSIONS before spawning anything — v1
 * deliberately does not auto-evict the oldest session; silently killing another in-flight debug
 * session is more surprising/dangerous than requiring an explicit debug_disconnect first. */
import { requireToolPath, programmerCliDir, type Config } from "../config.js";
import { GdbServerProcess } from "../process/gdbServer.js";
import { GdbMiClient } from "../process/gdbMiClient.js";
import { findFreePort } from "../process/freePort.js";
import { DebugSession } from "./debugSession.js";
import { StmcpError } from "../errors.js";
import { log } from "../logging.js";
import type { ConnectOptions } from "../types.js";

export class SessionManager {
  private readonly sessions = new Map<string, DebugSession>();
  private readonly config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  list(): DebugSession[] {
    return [...this.sessions.values()];
  }

  get(id: string): DebugSession {
    const s = this.sessions.get(id);
    if (!s) throw new StmcpError("NOT_FOUND", `no debug session with id ${id}`);
    return s;
  }

  tryGet(id: string): DebugSession | undefined {
    return this.sessions.get(id);
  }

  /** Finds a live session already using the given ST-LINK serial (or any session, if serial is
   * unspecified) — used by flash_standalone's DEVICE_BUSY guard. */
  findSessionForSerial(serial: string | undefined): DebugSession | undefined {
    for (const s of this.sessions.values()) {
      if (serial === undefined || s.serial === undefined || s.serial === serial) return s;
    }
    return undefined;
  }

  async create(opts: ConnectOptions): Promise<DebugSession> {
    if (this.sessions.size >= this.config.maxSessions) {
      throw new StmcpError(
        "SESSION_LIMIT_EXCEEDED",
        `at the configured session limit (${this.config.maxSessions}). Disconnect an existing session first.`,
        { existingSessionIds: [...this.sessions.keys()] }
      );
    }

    const gdbServerPath = requireToolPath(this.config.tools.gdbServer, "ST-LINK_gdbserver");
    const armGdbPath = requireToolPath(this.config.tools.armGdb, "arm-none-eabi-gdb");
    const cliDir = programmerCliDir(this.config);
    const port = await findFreePort();

    const gdbServer = new GdbServerProcess({
      gdbServerPath,
      programmerCliDir: cliDir,
      port,
      serial: opts.serial ?? this.config.defaultSerial,
      frequencyKhz: opts.frequencyKhz ?? this.config.defaultFrequencyKhz,
      apId: opts.apId,
      interfaceMode: opts.interface ?? this.config.defaultInterface,
      readyTimeoutMs: this.config.gdbServerReadyTimeoutMs,
    });

    try {
      await gdbServer.start();
    } catch (err) {
      // start() can reject on a readiness timeout while the child process is still alive
      // (e.g. no probe attached) — make sure it doesn't leak.
      await gdbServer.stop(0).catch(() => {});
      throw err;
    }

    const gdbMi = new GdbMiClient({ gdbPath: armGdbPath });
    try {
      await gdbMi.start();
      await gdbMi.sendCommand(`-file-exec-and-symbols ${quoteArg(opts.elfPath)}`);
      await gdbMi.sendCommand(`-target-select extended-remote localhost:${port}`, { timeoutMs: 15000 });
    } catch (err) {
      await gdbMi.stop().catch(() => {});
      await gdbServer.stop().catch(() => {});
      throw err;
    }

    const session = new DebugSession({
      device: opts.device ?? this.config.defaultDevice,
      serial: opts.serial ?? this.config.defaultSerial,
      elfPath: opts.elfPath,
      gdbServer,
      gdbMi,
    });

    this.sessions.set(session.id, session);
    log.info("debug session created", { id: session.id, port, elfPath: opts.elfPath });
    return session;
  }

  /** Idempotent: destroying an already-gone session is a no-op, not an error. */
  async destroy(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    await session.destroy();
    log.info("debug session destroyed", { id });
  }

  async shutdownAll(overallTimeoutMs = 5000): Promise<void> {
    const ids = [...this.sessions.keys()];
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, overallTimeoutMs));
    await Promise.race([Promise.allSettled(ids.map((id) => this.destroy(id))), timeout]);
    // Anything still tracked after the timeout gets a hard, synchronous-ish kill sweep.
    for (const id of this.sessions.keys()) {
      const s = this.sessions.get(id);
      this.sessions.delete(id);
      s?.gdbMi.stop(0).catch(() => {});
      s?.gdbServer.stop(0).catch(() => {});
    }
  }
}

function quoteArg(path: string): string {
  // gdb MI console-style argument quoting: wrap in double quotes, escape embedded quotes/backslashes.
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
