/** Wrappers around STM32_Programmer_CLI for one-shot operations: probe listing, standalone
 * flashing. STM32_Programmer_CLI always exits 0 even when no probe is found (confirmed
 * live in this session: `--list` with zero ST-LINKs attached prints "No ST-Link detected!" inside
 * the "=====  STLink Interface  =====" section and still exits 0) — so every parser here works off
 * the (ANSI-stripped) text output, never the exit code alone, and treats "found zero probe blocks"
 * as a normal empty result rather than an error.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { StmcpError } from "../errors.js";
import { log } from "../logging.js";
import type { ProbeInfo } from "../types.js";

const execFileAsync = promisify(execFile);

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

export interface RunResult {
  stdout: string;
  exitCode: number;
}

export async function runProgrammerCli(programmerCliPath: string, args: string[], timeoutMs = 30000): Promise<RunResult> {
  log.info("running STM32_Programmer_CLI", { args });
  try {
    const { stdout } = await execFileAsync(programmerCliPath, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return { stdout: stripAnsi(stdout), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; code?: number | string; killed?: boolean; signal?: string; message: string };
    if (e.killed) {
      throw new StmcpError("TIMEOUT", `STM32_Programmer_CLI timed out after ${timeoutMs}ms`, { args });
    }
    if (typeof e.code === "string") throw new StmcpError("INTERNAL", `could not run STM32_Programmer_CLI: ${e.message}`);
    // A non-zero exit is still meaningful text output (e.g. connect failure) — surface it as
    // TARGET_ERROR with the captured stdout rather than a bare internal error.
    return { stdout: stripAnsi(e.stdout ?? ""), exitCode: e.code ?? 1 };
  }
}

/** Extracts the text between a "===== <title> =====" header and the next such header (or EOF). */
function extractSection(text: string, titleRe: RegExp): string {
  const lines = text.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (titleRe.test(lines[i]!)) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (/^=====/.test(lines[i]!.trim())) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** Parses the "===== STLink Interface =====" section into a list of probes. Robust to the exact
 * wording of the "no probe" message — it works by finding "ST-LINK SN" lines, not by matching a
 * negative-case string. */
export function parseProbeList(rawOutput: string): ProbeInfo[] {
  const clean = stripAnsi(rawOutput);
  const section = extractSection(clean, /STLink Interface/i);
  const blocks = section.split(/ST-Link Probe \d+\s*:/i).slice(1);
  const probes: ProbeInfo[] = [];
  for (const block of blocks) {
    const snMatch = /ST-LINK SN\s*:\s*(\S+)/i.exec(block);
    if (!snMatch) continue;
    const fwMatch = /ST-LINK FW\s*:\s*(\S+)/i.exec(block);
    const boardMatch = /Board Name\s*:\s*(\S+)/i.exec(block);
    probes.push({
      serial: snMatch[1]!,
      firmwareVersion: fwMatch?.[1],
      board: boardMatch?.[1],
      raw: block.trim(),
    });
  }
  return probes;
}

export async function listProbes(programmerCliPath: string): Promise<ProbeInfo[]> {
  const { stdout } = await runProgrammerCli(programmerCliPath, ["--list"]);
  return parseProbeList(stdout);
}

export interface FlashOptions {
  file: string;
  address?: string;
  serial?: string;
  frequencyKhz?: number;
  reset?: "hard" | "soft" | "none";
  run?: boolean;
  verify?: boolean;
}

function connectArgs(opts: { serial?: string; frequencyKhz?: number }): string[] {
  const parts = ["port=swd"];
  if (opts.serial) parts.push(`sn=${opts.serial}`);
  if (opts.frequencyKhz) parts.push(`freq=${opts.frequencyKhz}`);
  return ["--connect", parts.join(" ")];
}

let runningFlash: Promise<unknown> = Promise.resolve();

/** Settles when no flash is in progress. Exiting earlier could leave the chip half programmed. */
export async function flashFinished(): Promise<void> {
  await runningFlash.catch(() => {});
}

/** One-shot standalone flash, mirroring the project's existing .vscode/tasks.json "CubeProg: Flash"
 * task shape: --connect port=swd sn=<sn> --download <file> [addr] [-v] [-hardRst|-rst|--start].
 * A reset starts the firmware by itself. --start jumps to its address without one, so it is only for
 * reset "none": after a reset it would jump into firmware that is already running. */
export async function flash(programmerCliPath: string, opts: FlashOptions): Promise<RunResult> {
  const args = [...connectArgs(opts), "--download", opts.file];
  if (opts.address) args.push(opts.address);
  if (opts.verify !== false) args.push("-v");
  if (opts.reset === "hard") args.push("-hardRst");
  else if (opts.reset === "soft") args.push("-rst");
  else if (opts.run) args.push("--start");

  const run = runProgrammerCli(programmerCliPath, args, 60000);
  runningFlash = run;
  const result = await run;
  // Error lines start with "Error". The word elsewhere can be part of the file name.
  if (result.exitCode !== 0 || /^\s*error\b/im.test(result.stdout)) {
    throw new StmcpError("TARGET_ERROR", "STM32_Programmer_CLI flash failed", {
      exitCode: result.exitCode,
      output: result.stdout,
    });
  }
  return result;
}
