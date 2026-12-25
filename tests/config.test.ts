import { afterEach, describe, expect, it } from "vitest";
import { resetConfigCache, resolveConfig } from "../src/config.js";

describe("flash guard range settings", () => {
  afterEach(() => {
    delete process.env.STMCP_FLASH_RANGE_END;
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
});
