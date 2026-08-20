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
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("exit", () => {
    // Synchronous best-effort safety net: async work cannot run in an 'exit' handler, so this
    // directly SIGKILLs anything still tracked rather than awaiting graceful shutdown.
    for (const session of sessions.list()) {
      try {
        if (session.gdbMi.pid) process.kill(session.gdbMi.pid, "SIGKILL");
      } catch {
        // already gone
      }
      try {
        if (session.gdbServer.pid) process.kill(session.gdbServer.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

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
