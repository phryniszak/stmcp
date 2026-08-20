/** Centralized error taxonomy for the whole server. Every tool handler is wrapped by
 * withErrorHandling() below so this is the single place error shapes are decided. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { log } from "./logging.js";

export type StmcpErrorCode =
  | "NOT_FOUND"
  | "INVALID_PARAMS"
  | "DISCONNECTED"
  | "TIMEOUT"
  | "DEVICE_BUSY"
  | "PERMISSION_DENIED"
  | "TARGET_ERROR"
  | "SESSION_LIMIT_EXCEEDED"
  | "INTERNAL";

export interface StmcpErrorBody {
  code: StmcpErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export class StmcpError extends Error {
  readonly code: StmcpErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: StmcpErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "StmcpError";
    this.code = code;
    this.details = details;
  }

  toBody(): StmcpErrorBody {
    const body: StmcpErrorBody = { code: this.code, message: this.message };
    if (this.details) body.details = this.details;
    return body;
  }
}

/** Coerce any thrown value into an StmcpError, defaulting unknown errors to INTERNAL. */
export function toStmcpError(err: unknown): StmcpError {
  if (err instanceof StmcpError) return err;
  if (err instanceof Error) return new StmcpError("INTERNAL", err.message, { stack: err.stack });
  return new StmcpError("INTERNAL", String(err));
}

export function toToolResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function toErrorToolResult(err: unknown): CallToolResult {
  const e = toStmcpError(err);
  return { content: [{ type: "text", text: JSON.stringify(e.toBody(), null, 2) }], isError: true };
}

/** Wraps a tool handler so every domain error (StmcpError thrown anywhere in the call chain) is
 * caught once, here, and turned into a structured `isError: true` tool result instead of a raw
 * JSON-RPC error — so the calling agent sees the error's code/message/details in-band and can
 * reason/retry, matching the plan's "standardize on isError tool results" decision. */
export function withErrorHandling<Args>(
  handler: (args: Args) => Promise<unknown>
): (args: Args) => Promise<CallToolResult> {
  return async (args: Args): Promise<CallToolResult> => {
    try {
      const result = await handler(args);
      return toToolResult(result ?? { ok: true });
    } catch (err) {
      const stmcpErr = toStmcpError(err);
      log.error("tool call failed", { code: stmcpErr.code, message: stmcpErr.message });
      return toErrorToolResult(stmcpErr);
    }
  };
}
