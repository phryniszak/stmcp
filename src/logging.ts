/** stderr-only logger. stdout is reserved exclusively for the MCP stdio JSON-RPC channel —
 * never write to stdout anywhere in this codebase outside the MCP SDK transport itself. */
import { appendFileSync } from "node:fs";

export type LogLevel = "error" | "warn" | "info" | "debug";

const LEVELS: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

const envLevel = process.env.STMCP_LOG_LEVEL ?? "";
let currentLevel: LogLevel = Object.hasOwn(LEVELS, envLevel) ? (envLevel as LogLevel) : "info";
let logFile: string | undefined = process.env.STMCP_LOG_FILE;

export function configureLogging(opts: { level?: LogLevel; file?: string }): void {
  if (opts.level) currentLevel = opts.level;
  if (opts.file) logFile = opts.file;
}

function write(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
  if (LEVELS[level] > LEVELS[currentLevel]) return;
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}${
    meta ? " " + JSON.stringify(meta) : ""
  }\n`;
  process.stderr.write(line);
  if (logFile) {
    try {
      appendFileSync(logFile, line);
    } catch {
      // best-effort; never let file logging crash the server
    }
  }
}

export const log = {
  error: (msg: string, meta?: Record<string, unknown>) => write("error", msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => write("warn", msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => write("info", msg, meta),
  debug: (msg: string, meta?: Record<string, unknown>) => write("debug", msg, meta),
};
