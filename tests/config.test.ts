import { afterEach, describe, expect, it } from "vitest";
import { resetConfigCache, resolveConfig } from "../src/config.js";

describe("number settings", () => {
  afterEach(() => {
    delete process.env.STMCP_FLASH_RANGE_END;
    delete process.env.STMCP_MAX_SESSIONS;
    resetConfigCache();
  });

  it("uses a valid value", () => {
    process.env.STMCP_FLASH_RANGE_END = "0x08080000";
    resetConfigCache();
    expect(resolveConfig().flashRange).toEqual({ start: 0x08000000, end: 0x08080000 });
  });

  it("keeps the default if the value is not a number, instead of switching the guard off", () => {
    process.env.STMCP_FLASH_RANGE_END = "0x0808000O";
    resetConfigCache();
    expect(resolveConfig().flashRange).toEqual({ start: 0x08000000, end: 0x08020000 });
  });

  it("keeps the session limit if the value is not a number", () => {
    process.env.STMCP_MAX_SESSIONS = "one";
    resetConfigCache();
    expect(resolveConfig().maxSessions).toBe(1);
  });
});
