/** Environment/config resolution.
 *
 * Resolution order per binary (ST-LINK_gdbserver / STM32_Programmer_CLI / arm-none-eabi-gdb):
 *   1. A specific override env var (STMCP_GDBSERVER_PATH / STMCP_PROGRAMMER_CLI_PATH / STMCP_ARM_GDB_PATH).
 *   2. STMCP_CUBECLT_PATH env var, if set — prefer introspecting via STM32CubeCLT_metadata.sh -j,
 *      falling back to known-good relative subdirectories for this CLT layout.
 *   3. PATH lookup — this is the *expected default* in this environment: the STM32CubeCLT installer
 *      already adds STLink-gdb-server/bin, STM32CubeProgrammer/bin and GNU-tools-for-STM32/bin to PATH.
 *   4. Glob fallback under ~/st/stm32cubeclt*, else a hardcoded last-resort path.
 * Resolution never throws — an unresolved tool is recorded as `undefined` and only turns into an
 * error (NOT_FOUND) the first time a tool handler actually needs it, via requireToolPath().
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { StmcpError } from "./errors.js";
import { log } from "./logging.js";

export interface ResolvedTool {
  path: string | undefined;
  source: "override" | "cubeclt-metadata" | "cubeclt-relative" | "path" | "glob-fallback" | "hardcoded" | "not-found";
}

export interface ToolPaths {
  gdbServer: ResolvedTool;
  programmerCli: ResolvedTool;
  armGdb: ResolvedTool;
}

export interface SecurityConfig {
  allowFlashErase: boolean;
  allowMemoryWrite: boolean;
  allowFlashAddressWrite: boolean;
  allowedFilePaths: string[];
  maxFileSizeBytes: number;
}

export interface FlashRange {
  start: number;
  end: number;
}

export interface Config {
  tools: ToolPaths;
  cubeCltRoot: string | undefined;
  defaultDevice: string;
  defaultInterface: "swd" | "jtag";
  defaultFrequencyKhz: number;
  defaultSerial: string | undefined;
  maxSessions: number;
  gdbServerReadyTimeoutMs: number;
  security: SecurityConfig;
  /** Address window treated as "flash" for the allowFlashAddressWrite guard. */
  flashRange: FlashRange;
  /** Flash controller registers, protected by the same guard: they unlock flash and option bytes. */
  flashRegsRange: FlashRange;
}

const HARDCODED_FALLBACK_CUBECLT = "/home/pawel/st/stm32cubeclt_1.22.0";

const BIN_NAMES = {
  gdbServer: "ST-LINK_gdbserver",
  programmerCli: "STM32_Programmer_CLI",
  armGdb: "arm-none-eabi-gdb",
} as const;

const CUBECLT_RELATIVE_SUBPATHS: Record<keyof typeof BIN_NAMES, string> = {
  gdbServer: "STLink-gdb-server/bin",
  programmerCli: "STM32CubeProgrammer/bin",
  armGdb: "GNU-tools-for-STM32/bin",
};

function isExecutableFile(p: string): boolean {
  try {
    const st = statSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function findOnPath(binName: string): string | undefined {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, binName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function globCubeCltRoots(): string[] {
  const roots: string[] = [];
  const searchDirs = [join(homedir(), "st"), "/opt/st", "/usr/local"];
  for (const dir of searchDirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (/^stm32cubeclt/i.test(entry)) {
        const full = join(dir, entry);
        try {
          if (statSync(full).isDirectory()) roots.push(full);
        } catch {
          // ignore
        }
      }
    }
  }
  // Highest version string first (lexical sort is good enough for x.y.z with consistent digit widths).
  roots.sort().reverse();
  return roots;
}

function readCubeCltMetadata(root: string): Record<string, string> | undefined {
  const script = join(root, "STM32CubeCLT_metadata.sh");
  if (!existsSync(script)) return undefined;
  try {
    const out = execFileSync(script, ["-j"], { encoding: "utf8", timeout: 5000 });
    return JSON.parse(out) as Record<string, string>;
  } catch (err) {
    log.warn("STM32CubeCLT_metadata.sh failed, falling back to relative subpaths", {
      root,
      error: String(err),
    });
    return undefined;
  }
}

const METADATA_KEY_BY_TOOL: Record<keyof typeof BIN_NAMES, string> = {
  gdbServer: "STLinkGDBServer",
  programmerCli: "STM32CubeProgrammer",
  armGdb: "GNUToolsForSTM32",
};

function resolveFromCubeCltRoot(
  tool: keyof typeof BIN_NAMES,
  root: string,
  metadata: Record<string, string> | undefined
): { path: string; source: "cubeclt-metadata" | "cubeclt-relative" } | undefined {
  const binName = BIN_NAMES[tool];
  const metaKey = METADATA_KEY_BY_TOOL[tool];
  if (metadata && metadata[metaKey]) {
    const candidate = join(metadata[metaKey], binName);
    if (isExecutableFile(candidate)) return { path: candidate, source: "cubeclt-metadata" };
  }
  const relative = join(root, CUBECLT_RELATIVE_SUBPATHS[tool], binName);
  if (isExecutableFile(relative)) return { path: relative, source: "cubeclt-relative" };
  return undefined;
}

const OVERRIDE_ENV_BY_TOOL: Record<keyof typeof BIN_NAMES, string> = {
  gdbServer: "STMCP_GDBSERVER_PATH",
  programmerCli: "STMCP_PROGRAMMER_CLI_PATH",
  armGdb: "STMCP_ARM_GDB_PATH",
};

function resolveTool(tool: keyof typeof BIN_NAMES, cubeCltPath: string | undefined): ResolvedTool {
  const overrideEnv = OVERRIDE_ENV_BY_TOOL[tool];
  const override = process.env[overrideEnv];
  if (override) {
    if (isExecutableFile(override)) return { path: override, source: "override" };
    log.warn(`${overrideEnv} is set but does not point to an executable file`, { path: override });
  }

  if (cubeCltPath) {
    const metadata = readCubeCltMetadata(cubeCltPath);
    const fromRoot = resolveFromCubeCltRoot(tool, cubeCltPath, metadata);
    if (fromRoot) return fromRoot;
  }

  const onPath = findOnPath(BIN_NAMES[tool]);
  if (onPath) return { path: onPath, source: "path" };

  for (const root of globCubeCltRoots()) {
    const fromRoot = resolveFromCubeCltRoot(tool, root, readCubeCltMetadata(root));
    if (fromRoot) return { path: fromRoot.path, source: "glob-fallback" };
  }

  const hardcoded = resolveFromCubeCltRoot(tool, HARDCODED_FALLBACK_CUBECLT, undefined);
  if (hardcoded) return { path: hardcoded.path, source: "hardcoded" };

  return { path: undefined, source: "not-found" };
}

function parseBoolEnv(name: string, defaultValue: boolean): boolean {
  const v = process.env[name];
  if (v === undefined) return defaultValue;
  return v === "1" || v.toLowerCase() === "true";
}

function parseListEnv(name: string): string[] {
  const v = process.env[name];
  if (!v) return [];
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A guard address. Falls back to the default if it is not a number, so a typo can't switch the guard off. */
function parseAddressEnv(name: string, defaultValue: number): number {
  const v = process.env[name];
  if (!v) return defaultValue;
  const n = Number(v);
  if (Number.isInteger(n) && n >= 0) return n;
  log.warn(`${name} is not a valid address, using the default`, { value: v, default: defaultValue });
  return defaultValue;
}

let cached: Config | undefined;

export function resolveConfig(): Config {
  if (cached) return cached;

  const cubeCltPath = process.env.STMCP_CUBECLT_PATH;

  const tools: ToolPaths = {
    gdbServer: resolveTool("gdbServer", cubeCltPath),
    programmerCli: resolveTool("programmerCli", cubeCltPath),
    armGdb: resolveTool("armGdb", cubeCltPath),
  };

  for (const [name, resolved] of Object.entries(tools)) {
    if (resolved.path) {
      log.info(`resolved ${name}`, { path: resolved.path, source: resolved.source });
    } else {
      log.warn(`could not resolve ${name} — tools depending on it will fail until configured`, {
        triedOverrideEnv: OVERRIDE_ENV_BY_TOOL[name as keyof typeof BIN_NAMES],
      });
    }
  }

  cached = {
    tools,
    cubeCltRoot: cubeCltPath ?? globCubeCltRoots()[0] ?? undefined,
    defaultDevice: process.env.STMCP_DEFAULT_DEVICE ?? "STM32G431CBTx",
    defaultInterface: (process.env.STMCP_DEFAULT_INTERFACE as "swd" | "jtag") ?? "swd",
    defaultFrequencyKhz: Number(process.env.STMCP_DEFAULT_FREQUENCY_KHZ ?? "4000"),
    defaultSerial: process.env.STMCP_STLINK_SERIAL,
    maxSessions: Number(process.env.STMCP_MAX_SESSIONS ?? "1"),
    gdbServerReadyTimeoutMs: Number(process.env.STMCP_GDBSERVER_READY_TIMEOUT_MS ?? "8000"),
    security: {
      allowFlashErase: parseBoolEnv("STMCP_ALLOW_FLASH_ERASE", false),
      allowMemoryWrite: parseBoolEnv("STMCP_ALLOW_MEMORY_WRITE", true),
      allowFlashAddressWrite: parseBoolEnv("STMCP_ALLOW_FLASH_ADDRESS_WRITE", false),
      allowedFilePaths: parseListEnv("STMCP_ALLOWED_FILE_PATHS"),
      maxFileSizeBytes: Number(process.env.STMCP_MAX_FILE_SIZE_BYTES ?? String(16 * 1024 * 1024)),
    },
    flashRange: {
      start: parseAddressEnv("STMCP_FLASH_RANGE_START", 0x08000000),
      end: parseAddressEnv("STMCP_FLASH_RANGE_END", 0x08020000), // 128KB default, STM32G431CB
    },
    flashRegsRange: {
      start: parseAddressEnv("STMCP_FLASH_REGS_START", 0x40022000), // STM32G4
      end: parseAddressEnv("STMCP_FLASH_REGS_END", 0x40022400),
    },
  };

  return cached;
}

/** Reset the cached config — test-only helper. */
export function resetConfigCache(): void {
  cached = undefined;
}

export function requireToolPath(resolved: ResolvedTool, toolLabel: string): string {
  if (!resolved.path) {
    throw new StmcpError(
      "NOT_FOUND",
      `${toolLabel} could not be resolved. Set an override env var, STMCP_CUBECLT_PATH, or ensure it is on PATH. Run 'doctor' for details.`
    );
  }
  return resolved.path;
}

export function programmerCliDir(config: Config): string {
  const p = requireToolPath(config.tools.programmerCli, "STM32_Programmer_CLI");
  return dirname(p);
}
