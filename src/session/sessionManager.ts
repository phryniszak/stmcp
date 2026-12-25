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
import { quoteMiArg } from "../util.js";

export class SessionManager {
  private readonly sessions = new Map<string, DebugSession>();
  private readonly config: Config;
  /** Every child process that may still run, also while connecting or disconnecting. */
  private readonly children = new Set<GdbServerProcess | GdbMiClient>();
  private connecting = 0;
  private closed = false;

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

  get isConnecting(): boolean {
    return this.connecting > 0;
  }

  async create(opts: ConnectOptions): Promise<DebugSession> {
    if (this.closed) throw new StmcpError("DISCONNECTED", "the server is shutting down");
    // Sessions still being opened count too, or two calls at once could exceed the limit.
    if (this.sessions.size + this.connecting >= this.config.maxSessions) {
      throw new StmcpError(
        "SESSION_LIMIT_EXCEEDED",
        `at the configured session limit (${this.config.maxSessions}). Disconnect an existing session first.`,
        { existingSessionIds: [...this.sessions.keys()] }
      );
    }
    this.connecting++;
    try {
      return await this.connect(opts);
    } finally {
      this.connecting--;
    }
  }

  private async connect(opts: ConnectOptions): Promise<DebugSession> {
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
      attach: opts.attach,
      interfaceMode: opts.interface ?? this.config.defaultInterface,
      readyTimeoutMs: this.config.gdbServerReadyTimeoutMs,
    });

    this.children.add(gdbServer);
    try {
      await gdbServer.start();
    } catch (err) {
      // start() can reject on a readiness timeout while the child process is still alive
      // (e.g. no probe attached) — make sure it doesn't leak.
      await this.stopChild(gdbServer, 0);
      throw err;
    }

    const gdbMi = new GdbMiClient({ gdbPath: armGdbPath });
    this.children.add(gdbMi);
    try {
      await gdbMi.start();
      await gdbMi.sendCommand(`-file-exec-and-symbols ${quoteMiArg(opts.elfPath)}`);
      await gdbMi.sendCommand(`-target-select extended-remote localhost:${port}`, { timeoutMs: 15000 });
    } catch (err) {
      await this.stopChild(gdbMi);
      await this.stopChild(gdbServer);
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
    // gdb owns the connection to the server, so it goes first.
    await this.stopChild(session.gdbMi);
    await this.stopChild(session.gdbServer);
    log.info("debug session destroyed", { id });
  }

  private async stopChild(child: GdbServerProcess | GdbMiClient, graceMs?: number): Promise<void> {
    await child.stop(graceMs).catch(() => {});
    this.children.delete(child);
  }

  async shutdownAll(overallTimeoutMs = 5000): Promise<void> {
    this.closed = true;
    const ids = [...this.sessions.keys()];
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, overallTimeoutMs)));
    await Promise.race([Promise.allSettled(ids.map((id) => this.destroy(id))), timeout]);
    clearTimeout(timer);
    this.killAll();
  }

  /** Synchronous, for the process 'exit' handler: kills whatever is still running. */
  killAll(): void {
    for (const child of this.children) child.kill();
    this.children.clear();
  }
}
