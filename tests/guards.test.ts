import { describe, expect, it } from "vitest";
import { writeFileSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureElfFile, ensureFirmwareFile, ensureMemoryWriteAllowed, resolveAllowedFilePath } from "../src/tools/guards.js";
import type { SecurityConfig, FlashRange } from "../src/config.js";

const baseSecurity: SecurityConfig = {
  allowMemoryWrite: true,
  allowFlashAddressWrite: false,
  allowedFilePaths: [],
  maxFileSizeBytes: 16 * 1024 * 1024,
};

const flashRange: FlashRange = { start: 0x08000000, end: 0x08020000 };

describe("ensureMemoryWriteAllowed", () => {
  it("throws when memory write is globally disabled", () => {
    expect(() => ensureMemoryWriteAllowed({ ...baseSecurity, allowMemoryWrite: false }, flashRange, "0x20000000", 4)).toThrow();
  });

  it("allows a RAM write by default (0x20000000 is outside the flash window)", () => {
    expect(() => ensureMemoryWriteAllowed(baseSecurity, flashRange, "0x20000000", 4)).not.toThrow();
  });

  it("blocks a write inside the flash address window by default", () => {
    expect(() => ensureMemoryWriteAllowed(baseSecurity, flashRange, "0x08000100", 4)).toThrow(/flash window/);
  });

  it("allows a flash-window write when explicitly enabled", () => {
    expect(() =>
      ensureMemoryWriteAllowed({ ...baseSecurity, allowFlashAddressWrite: true }, flashRange, "0x08000100", 4)
    ).not.toThrow();
  });

  it("accepts numeric addresses too", () => {
    expect(() => ensureMemoryWriteAllowed(baseSecurity, flashRange, 0x20000000, 4)).not.toThrow();
  });
});

describe("resolveAllowedFilePath", () => {
  const dir = mkdtempSync(join(tmpdir(), "stmcp-guard-test-"));
  const filePath = join(dir, "firmware.elf");
  writeFileSync(filePath, "fake elf content");

  it("throws NOT_FOUND for a missing file", () => {
    expect(() => resolveAllowedFilePath(baseSecurity, join(dir, "missing.elf"))).toThrow(/NOT_FOUND|does not exist/);
  });

  it("resolves an existing file with no allowlist configured", () => {
    expect(resolveAllowedFilePath(baseSecurity, filePath)).toBe(filePath);
  });

  it("rejects a file larger than maxFileSizeBytes", () => {
    expect(() => resolveAllowedFilePath({ ...baseSecurity, maxFileSizeBytes: 1 }, filePath)).toThrow(/exceeds max allowed size/);
  });

  it("rejects a file outside the configured allowlist", () => {
    const otherDir = mkdtempSync(join(tmpdir(), "stmcp-guard-other-"));
    expect(() => resolveAllowedFilePath({ ...baseSecurity, allowedFilePaths: [otherDir] }, filePath)).toThrow(/outside the configured allowlist/);
  });

  it("accepts a file inside the configured allowlist", () => {
    expect(() => resolveAllowedFilePath({ ...baseSecurity, allowedFilePaths: [dir] }, filePath)).not.toThrow();
  });

  it("accepts an allowlist folder given through a symlink", () => {
    const link = join(mkdtempSync(join(tmpdir(), "stmcp-guard-link-")), "fw");
    symlinkSync(dir, link);
    expect(resolveAllowedFilePath({ ...baseSecurity, allowedFilePaths: [link] }, filePath)).toBe(filePath);
  });

  it("rejects a symlink inside the allowlist that points outside", () => {
    const allowed = mkdtempSync(join(tmpdir(), "stmcp-guard-in-"));
    symlinkSync(filePath, join(allowed, "firmware.elf"));
    expect(() => resolveAllowedFilePath({ ...baseSecurity, allowedFilePaths: [allowed] }, join(allowed, "firmware.elf"))).toThrow(/outside/);
  });

  it("accepts only firmware files", () => {
    expect(() => ensureFirmwareFile("/x/fw.HEX")).not.toThrow();
    expect(() => ensureFirmwareFile("/home/me/.ssh/id_ed25519")).toThrow(/not a firmware file/);
    expect(() => ensureElfFile(filePath)).toThrow(/not an ELF file/);
  });
});
