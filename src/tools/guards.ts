/** Security/safety guards. Called at the top of the relevant tool handler, before any
 * child-process/hardware interaction — pure functions, unit-testable without hardware. */
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { StmcpError } from "../errors.js";
import { parseAddress } from "../util.js";
import type { SecurityConfig, FlashRange } from "../config.js";

export function ensureFlashEraseAllowed(security: SecurityConfig): void {
  if (!security.allowFlashErase) {
    throw new StmcpError(
      "PERMISSION_DENIED",
      "flash erase is disabled. Set STMCP_ALLOW_FLASH_ERASE=1 to allow it — this is a destructive operation."
    );
  }
}

/** Refuses gdb's $_shell() function, which runs a command on this PC. gdb has no usable shell here
 * anyway (see gdbMiClient.ts); this gives a clear error instead of a strange exit code. */
export function ensureSafeExpression(expression: string): void {
  if (/\$_shell/.test(expression)) {
    throw new StmcpError("PERMISSION_DENIED", "$_shell is not allowed: it would run a command on the host");
  }
}

/** Blocks memory_write when general write is disabled, or when the target range falls inside the
 * flash address window or the flash controller registers and allowFlashAddressWrite is false — a raw memory write straight to flash
 * without the proper unlock/erase sequence will silently no-op or corrupt on Cortex-M, so the
 * sanctioned paths there are flash_standalone / flash_load_in_session, not memory_write. */
export function ensureMemoryWriteAllowed(
  security: SecurityConfig,
  flashRange: FlashRange,
  address: string | number,
  lengthBytes: number,
  flashRegsRange?: FlashRange
): void {
  if (!security.allowMemoryWrite) {
    throw new StmcpError("PERMISSION_DENIED", "memory writes are disabled. Set STMCP_ALLOW_MEMORY_WRITE=1 to allow them.");
  }
  const addr = parseAddress(address);
  const end = addr + Math.max(lengthBytes, 1) - 1;
  const overlaps = (r: FlashRange) => addr < r.end && end >= r.start;
  const overlapsFlash = overlaps(flashRange);
  if (overlapsFlash && !security.allowFlashAddressWrite) {
    throw new StmcpError(
      "PERMISSION_DENIED",
      `address range overlaps the flash window (0x${flashRange.start.toString(16)}-0x${flashRange.end.toString(16)}); ` +
        "raw memory_write cannot safely program flash. Use flash_standalone or flash_load_in_session instead, " +
        "or set STMCP_ALLOW_FLASH_ADDRESS_WRITE=1 if you really mean a raw write.",
      { address: addr, lengthBytes }
    );
  }
  if (flashRegsRange && overlaps(flashRegsRange) && !security.allowFlashAddressWrite) {
    throw new StmcpError(
      "PERMISSION_DENIED",
      `address range overlaps the flash controller registers (0x${flashRegsRange.start.toString(16)}-0x${flashRegsRange.end.toString(16)}), ` +
        "which can erase flash or change option bytes. Set STMCP_ALLOW_FLASH_ADDRESS_WRITE=1 if you really mean it, " +
        "or STMCP_FLASH_REGS_START/END if this chip has them elsewhere.",
      { address: addr, lengthBytes }
    );
  }
}

/** Validates a file path argument (ELF/bin for flash or debug_connect): must exist, be within
 * size limits, and — if an allowlist is configured — be under one of its roots. Returns the
 * resolved absolute path. */
export function resolveAllowedFilePath(security: SecurityConfig, inputPath: string): string {
  const abs = resolvePath(inputPath);
  if (!existsSync(abs)) {
    throw new StmcpError("NOT_FOUND", `file does not exist: ${inputPath}`);
  }
  const stat = statSync(abs);
  if (!stat.isFile()) {
    throw new StmcpError("INVALID_PARAMS", `not a regular file: ${inputPath}`);
  }
  if (stat.size > security.maxFileSizeBytes) {
    throw new StmcpError("PERMISSION_DENIED", `file exceeds max allowed size (${security.maxFileSizeBytes} bytes): ${inputPath}`, {
      size: stat.size,
    });
  }
  if (security.allowedFilePaths.length > 0) {
    const real = realpathSync(abs);
    const allowed = security.allowedFilePaths.some((root) => real === root || real.startsWith(root.endsWith("/") ? root : root + "/"));
    if (!allowed) {
      throw new StmcpError("PERMISSION_DENIED", `file is outside the configured allowlist (STMCP_ALLOWED_FILE_PATHS): ${inputPath}`);
    }
  }
  return abs;
}
