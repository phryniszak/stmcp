#!/usr/bin/env node
/** Entrypoint. Dispatches on argv[1]:
 *   (no args) / serve  -> starts the MCP server on stdio
 *   doctor [--json]    -> runs environment/hardware pre-flight checks and exits (no MCP session)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveConfig } from "./config.js";
import { SessionManager } from "./session/sessionManager.js";
import { registerAllTools } from "./tools/index.js";
import { runDoctor } from "./doctor.js";
import { flashFinished } from "./process/programmerCli.js";
import { log } from "./logging.js";

async function serve(): Promise<void> {
  const config = resolveConfig();
  const sessions = new SessionManager(config);

  const server = new McpServer({ name: "stm32-stlink-mcp", version: "0.1.0" });
  registerAllTools(server, { config, sessions });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`received ${signal}, shutting down`);
    try {
      await sessions.shutdownAll();
      await flashFinished();
    } finally {
      process.exit(0);
    }
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void shutdown(signal));
  // If the client is gone, however it ended, nobody can use the sessions any more. Without this the
  // server and ST-LINK_gdbserver would keep running and hold the probe.
  process.stdin.on("end", () => void shutdown("end of input"));
  process.stdin.on("close", () => void shutdown("end of input"));
  // Safety net: async work can't run in an 'exit' handler, so this kills anything still running.
  process.on("exit", () => sessions.killAll());

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("stm32-stlink-mcp server connected on stdio");
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? "serve";

  if (mode === "doctor") {
    const json = process.argv.includes("--json");
    const exitCode = await runDoctor({ json });
    process.exit(exitCode);
    return;
  }

  if (mode !== "serve") {
    process.stderr.write(`unknown mode '${mode}'. Usage: stm32-stlink-mcp [serve|doctor] [--json]\n`);
    process.exit(1);
    return;
  }

  await serve();
}

main().catch((err) => {
  log.error("fatal error", { error: err instanceof Error ? err.stack ?? err.message : String(err) });
  process.exit(1);
});
