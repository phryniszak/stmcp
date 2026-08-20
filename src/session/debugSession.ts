import { randomUUID } from "node:crypto";
import type { GdbServerProcess } from "../process/gdbServer.js";
import type { GdbMiClient } from "../process/gdbMiClient.js";
import type { BreakpointInfo, SessionInfo, StopEvent } from "../types.js";

export interface DebugSessionInit {
  device?: string;
  serial?: string;
  elfPath: string;
  gdbServer: GdbServerProcess;
  gdbMi: GdbMiClient;
}

export class DebugSession {
  readonly id: string;
  readonly device: string | undefined;
  readonly serial: string | undefined;
  readonly elfPath: string;
  readonly gdbServer: GdbServerProcess;
  readonly gdbMi: GdbMiClient;
  readonly breakpoints = new Map<string, BreakpointInfo>();
  readonly createdAt: string;
  lastActivityAt: string;
  lastStop: StopEvent | undefined;

  constructor(init: DebugSessionInit) {
    this.id = randomUUID();
    this.device = init.device;
    this.serial = init.serial;
    this.elfPath = init.elfPath;
    this.gdbServer = init.gdbServer;
    this.gdbMi = init.gdbMi;
    this.createdAt = new Date().toISOString();
    this.lastActivityAt = this.createdAt;

    this.gdbMi.on("stopped", (ev: StopEvent) => {
      this.lastStop = ev;
      this.touch();
    });
  }

  touch(): void {
    this.lastActivityAt = new Date().toISOString();
  }

  toInfo(): SessionInfo {
    return {
      id: this.id,
      device: this.device,
      serial: this.serial,
      elfPath: this.elfPath,
      gdbServerPort: this.gdbServer.port,
      gdbServerPid: this.gdbServer.pid,
      gdbPid: this.gdbMi.pid,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      lastStop: this.lastStop,
      connected: this.gdbMi.pid !== undefined,
    };
  }

  async destroy(): Promise<void> {
    // gdb owns the extended-remote connection; tear it down first, then the server it was talking to.
    await this.gdbMi.stop();
    await this.gdbServer.stop();
  }
}
