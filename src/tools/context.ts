import type { Config } from "../config.js";
import type { SessionManager } from "../session/sessionManager.js";

/** Dependencies threaded into every tool's register() function. */
export interface ToolDeps {
  config: Config;
  sessions: SessionManager;
}
