/**
 * index.ts — Entry point
 * Parse CLI args, load workflow, start orchestrator, handle signals.
 */

import * as path from "path";
import { parseWorkflow, watchWorkflow } from "./workflow.js";
import { Orchestrator } from "./orchestrator.js";

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

interface CliArgs {
  workflowPath: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let workflowPath = path.join(process.cwd(), "WORKFLOW.md");
  let dryRun = false;

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run" || arg === "-n") {
      dryRun = true;
    } else if (arg === "--workflow" || arg === "-w") {
      workflowPath = argv[++i];
    } else if (arg.startsWith("--workflow=")) {
      workflowPath = arg.slice("--workflow=".length);
    }
  }

  return { workflowPath, dryRun };
}

// ---------------------------------------------------------------------------
// Structured log helper
// ---------------------------------------------------------------------------

function log(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), event, ...data }));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { workflowPath, dryRun } = parseArgs(process.argv);

  log("symphony:init", {
    version: "0.1.0",
    workflowPath,
    dryRun,
    node: process.version,
    pid: process.pid,
  });

  // Load workflow config
  let config;
  try {
    config = parseWorkflow(workflowPath);
  } catch (err) {
    log("symphony:config_error", { error: String(err) });
    process.exit(1);
  }

  log("symphony:config_loaded", {
    tracker: config.tracker.kind,
    teamId: config.tracker.team_id,
    label: config.tracker.dispatch_label,
    activeStates: config.tracker.active_states,
    maxConcurrent: config.agent.max_concurrent,
  });

  // Create orchestrator
  const orchestrator = new Orchestrator(config, dryRun);

  // Watch for config changes
  const watcher = watchWorkflow(workflowPath, (newConfig, err) => {
    if (err) {
      log("symphony:config_reload_error", { error: String(err) });
    } else {
      log("symphony:config_reloaded", { workflowPath });
      orchestrator.updateConfig(newConfig);
    }
  });

  // Graceful shutdown handler
  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log("symphony:shutdown", { signal });
    watcher.close();
    await orchestrator.stop();
    process.exit(0);
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Handle uncaught errors — log but don't crash
  process.on("uncaughtException", (err) => {
    log("symphony:uncaught_exception", { error: err.message, stack: err.stack });
  });
  process.on("unhandledRejection", (reason) => {
    log("symphony:unhandled_rejection", { reason: String(reason) });
  });

  // Start
  await orchestrator.start();

  log("symphony:running", {
    message: dryRun
      ? "Dry-run mode: will poll but not dispatch agents"
      : "Ready — polling Linear for tickets",
  });
}

main().catch((err) => {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    event: "symphony:fatal",
    error: String(err),
    stack: err?.stack,
  }));
  process.exit(1);
});
