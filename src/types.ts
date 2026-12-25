/** Shared types used across the process, session, and tools layers. */

/** A single parsed line of GDB/MI output. */
export type MiRecord =
  | { kind: "result"; token: number | null; cls: MiResultClass; results: Record<string, unknown> }
  | { kind: "async"; asyncKind: "exec" | "status" | "notify"; token: number | null; cls: string; results: Record<string, unknown> }
  | { kind: "stream"; streamKind: "console" | "target" | "log"; text: string }
  | { kind: "prompt" }
  | { kind: "other"; raw: string };

export type MiResultClass = "done" | "running" | "connected" | "error" | "exit";

/** Resolved result of an MI command: the flattened key/value results of a `^done` record. */
export type MiResult = Record<string, unknown>;

/** Info about one ST-LINK probe, as reported by STM32_Programmer_CLI --list. */
export interface ProbeInfo {
  serial: string;
  firmwareVersion?: string;
  board?: string;
  raw: string;
}

/** How a debug session was told to connect. */
export interface ConnectOptions {
  elfPath: string;
  device?: string;
  interface?: "swd" | "jtag";
  serial?: string;
  frequencyKhz?: number;
  apId?: number;
  haltOnConnect?: boolean;
  /** Connect to the running program without a reset. */
  attach?: boolean;
}

export interface StopEvent {
  reason?: string;
  pc?: string;
  frame?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface SessionInfo {
  id: string;
  device?: string;
  serial?: string;
  elfPath: string;
  gdbServerPort: number;
  gdbServerPid?: number;
  gdbPid?: number;
  createdAt: string;
  lastActivityAt: string;
  lastStop?: StopEvent;
  connected: boolean;
}

export interface BreakpointInfo {
  number: string;
  location: string;
  temporary: boolean;
  condition?: string;
  raw: Record<string, unknown>;
}
