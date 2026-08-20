/** `doctor` CLI mode: a standalone pre-flight check (outside the MCP protocol) so the environment
 * can be sanity-checked before ever starting the server. Reuses config.ts's resolution logic and
 * programmerCli.ts's listProbes() directly — no separate implementation. */
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveConfig, type ResolvedTool } from "./config.js";
import { listProbes, stripAnsi } from "./process/programmerCli.js";

const execFileAsync = promisify(execFile);

interface ToolCheck {
  name: string;
  resolved: ResolvedTool;
  version?: string;
  error?: string;
}

async function getVersion(path: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(path, args, { timeout: 5000 });
    const lines = stripAnsi(stdout || stderr)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && /[A-Za-z0-9]/.test(l) && !/^-+$/.test(l));
    return lines[0];
  } catch {
    return undefined;
  }
}

async function checkTool(name: string, resolved: ResolvedTool, versionArgs: string[]): Promise<ToolCheck> {
  if (!resolved.path) return { name, resolved, error: "not resolved" };
  const version = await getVersion(resolved.path, versionArgs);
  return { name, resolved, version };
}

export async function runDoctor(opts: { json?: boolean } = {}): Promise<number> {
  const config = resolveConfig();

  const checks = await Promise.all([
    checkTool("ST-LINK_gdbserver", config.tools.gdbServer, ["--version"]),
    checkTool("STM32_Programmer_CLI", config.tools.programmerCli, ["-version"]),
    checkTool("arm-none-eabi-gdb", config.tools.armGdb, ["--version"]),
  ]);

  const allToolsOk = checks.every((c) => c.resolved.path && !c.error);

  let probes: Awaited<ReturnType<typeof listProbes>> = [];
  let probeError: string | undefined;
  if (config.tools.programmerCli.path) {
    try {
      probes = await listProbes(config.tools.programmerCli.path);
    } catch (err) {
      probeError = String(err);
    }
  }

  const udevRuleFiles = ["49-stlinkv1.rules", "49-stlinkv2.rules", "49-stlinkv2-1.rules", "49-stlinkv3.rules"];
  const udevRulesPresent = udevRuleFiles.filter((f) => existsSync(`/etc/udev/rules.d/${f}`));

  const summary = !allToolsOk ? "FAIL" : probes.length === 0 ? "DEGRADED" : "OK";

  const report = {
    summary,
    cubeCltRoot: config.cubeCltRoot,
    tools: checks.map((c) => ({
      name: c.name,
      path: c.resolved.path,
      source: c.resolved.source,
      version: c.version,
      error: c.error,
    })),
    probes,
    probeError,
    udevRules: {
      expected: udevRuleFiles,
      present: udevRulesPresent,
      allPresent: udevRulesPresent.length === udevRuleFiles.length,
    },
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    printHuman(report);
  }

  return summary === "FAIL" ? 1 : 0;
}

function printHuman(report: {
  summary: string;
  cubeCltRoot: string | undefined;
  tools: Array<{ name: string; path?: string; source: string; version?: string; error?: string }>;
  probes: Array<{ serial: string; firmwareVersion?: string; board?: string }>;
  probeError?: string;
  udevRules: { expected: string[]; present: string[]; allPresent: boolean };
}): void {
  const lines: string[] = [];
  lines.push("stm32-stlink-mcp doctor");
  lines.push("========================");
  lines.push(`CubeCLT root: ${report.cubeCltRoot ?? "(not found — relying on PATH/overrides)"}`);
  lines.push("");
  lines.push("Tools:");
  for (const t of report.tools) {
    if (t.path) {
      lines.push(`  [ok] ${t.name} -> ${t.path} (via ${t.source})${t.version ? `\n        ${t.version}` : ""}`);
    } else {
      lines.push(`  [MISSING] ${t.name}: ${t.error ?? "not resolved"}`);
    }
  }
  lines.push("");
  lines.push("Connected ST-LINK probes:");
  if (report.probeError) {
    lines.push(`  [error] ${report.probeError}`);
  } else if (report.probes.length === 0) {
    lines.push("  (none detected — check USB connection and udev rules)");
  } else {
    for (const p of report.probes) {
      lines.push(`  [ok] serial=${p.serial} firmware=${p.firmwareVersion ?? "?"} board=${p.board ?? "?"}`);
    }
  }
  lines.push("");
  lines.push(`udev rules: ${report.udevRules.present.length}/${report.udevRules.expected.length} present` + (report.udevRules.allPresent ? "" : " (missing rules are the #1 cause of 'probe not detected despite being plugged in')"));
  lines.push("");
  lines.push(`Summary: ${report.summary}`);
  process.stdout.write(lines.join("\n") + "\n");
}
