import { StmcpError } from "./errors.js";

/** Parses an address given as a "0x..." hex string, a decimal string, or a number. */
export function parseAddress(input: string | number): number {
  if (typeof input === "number") return input;
  const trimmed = input.trim();
  const n = trimmed.toLowerCase().startsWith("0x") ? parseInt(trimmed, 16) : parseInt(trimmed, 10);
  if (Number.isNaN(n)) {
    throw new StmcpError("INVALID_PARAMS", `not a valid address: ${input}`);
  }
  return n;
}

export function toHex(n: number): string {
  return "0x" + n.toString(16).padStart(8, "0");
}
