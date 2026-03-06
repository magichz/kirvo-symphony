/**
 * workflow.ts — Config parser and template renderer
 * Parses WORKFLOW.md: YAML frontmatter + markdown prompt body
 * Watches for file changes and hot-reloads
 */

import * as fs from "fs";
import * as path from "path";
import { parse as parseYaml } from "yaml";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TrackerConfig {
  kind: "linear";
  api_key: string;
  team_id: string;
  project_slug?: string;
  active_states: string[];
  terminal_states: string[];
  dispatch_label: string;
}

export interface PollingConfig {
  interval_ms: number;
}

export interface WorkspaceConfig {
  root: string;  // directory for git worktrees
  repo: string;  // path to base repo
}

export interface AgentConfig {
  max_concurrent: number;
  command: string;
  output_format: "stream-json" | "json" | "text";
  turn_timeout_ms: number;
  max_retries: number;
  max_retry_backoff_ms: number;
}

export interface HooksConfig {
  after_create?: string;
  before_run?: string;
}

export interface WorkflowConfig {
  tracker: TrackerConfig;
  polling: PollingConfig;
  workspace: WorkspaceConfig;
  agent: AgentConfig;
  hooks: HooksConfig;
  // The markdown body (the prompt template)
  promptTemplate: string;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateConfig(raw: Record<string, unknown>): void {
  const required: string[] = [
    "tracker",
    "tracker.kind",
    "tracker.team_id",
    "tracker.dispatch_label",
    "polling",
    "polling.interval_ms",
    "workspace",
    "workspace.root",
    "workspace.repo",
    "agent",
    "agent.command",
  ];

  for (const field of required) {
    const parts = field.split(".");
    let cursor: unknown = raw;
    for (const part of parts) {
      if (cursor == null || typeof cursor !== "object") {
        throw new Error(`Workflow config missing required field: ${field}`);
      }
      cursor = (cursor as Record<string, unknown>)[part];
    }
    if (cursor == null) {
      throw new Error(`Workflow config missing required field: ${field}`);
    }
  }

  const tracker = raw.tracker as Record<string, unknown>;
  if (tracker.kind !== "linear") {
    throw new Error(`Unsupported tracker kind: ${tracker.kind} (only 'linear' is supported)`);
  }
}

// ---------------------------------------------------------------------------
// Env var resolution
// ---------------------------------------------------------------------------

function resolveEnv(value: unknown): unknown {
  if (typeof value === "string" && value.startsWith("$")) {
    const envKey = value.slice(1);
    const envVal = process.env[envKey];
    if (!envVal) {
      throw new Error(`Environment variable not set: ${envKey}`);
    }
    return envVal;
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, resolveEnv(v)])
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Tilde expansion
// ---------------------------------------------------------------------------

function expandHome(p: string): string {
  if (p.startsWith("~/")) {
    return path.join(process.env.HOME ?? "/root", p.slice(2));
  }
  return p;
}

// ---------------------------------------------------------------------------
// Frontmatter parser
// ---------------------------------------------------------------------------

function parseFrontmatter(content: string): { frontmatter: string; body: string } {
  const fm_regex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;
  const match = content.match(fm_regex);
  if (!match) {
    throw new Error("WORKFLOW.md must start with YAML frontmatter (--- ... ---)");
  }
  return { frontmatter: match[1], body: match[2].trim() };
}

// ---------------------------------------------------------------------------
// Main parse function
// ---------------------------------------------------------------------------

export function parseWorkflow(filePath: string): WorkflowConfig {
  const content = fs.readFileSync(filePath, "utf-8");
  const { frontmatter, body } = parseFrontmatter(content);

  let raw = parseYaml(frontmatter) as Record<string, unknown>;
  raw = resolveEnv(raw) as Record<string, unknown>;

  validateConfig(raw);

  // Expand tilde paths
  const workspace = raw.workspace as Record<string, string>;
  workspace.root = expandHome(workspace.root);
  workspace.repo = expandHome(workspace.repo);

  // Apply defaults
  const tracker = raw.tracker as TrackerConfig;
  if (!tracker.active_states) tracker.active_states = ["Todo"];
  if (!tracker.terminal_states) tracker.terminal_states = ["Done", "Cancelled", "Canceled"];

  const polling = raw.polling as PollingConfig;
  if (!polling.interval_ms) polling.interval_ms = 30_000;

  const agent = raw.agent as AgentConfig;
  if (!agent.max_concurrent) agent.max_concurrent = 3;
  if (!agent.output_format) agent.output_format = "stream-json";
  if (!agent.turn_timeout_ms) agent.turn_timeout_ms = 1_800_000;
  if (!agent.max_retries) agent.max_retries = 2;
  if (!agent.max_retry_backoff_ms) agent.max_retry_backoff_ms = 300_000;

  const hooks = (raw.hooks as HooksConfig) ?? {};

  return {
    tracker,
    polling,
    workspace: workspace as unknown as WorkspaceConfig,
    agent,
    hooks,
    promptTemplate: body,
  };
}

// ---------------------------------------------------------------------------
// Template rendering (mustache-style)
// ---------------------------------------------------------------------------

export interface TemplateVars {
  issue: {
    identifier: string;
    title: string;
    description: string;
    url?: string;
  };
  attempt: number;
}

export function renderTemplate(template: string, vars: TemplateVars): string {
  let result = template;

  // Flatten vars for simple mustache substitution
  const flat: Record<string, string> = {
    "issue.identifier": vars.issue.identifier,
    "issue.title": vars.issue.title,
    "issue.description": vars.issue.description ?? "",
    "issue.url": vars.issue.url ?? "",
    attempt: String(vars.attempt),
  };

  for (const [key, value] of Object.entries(flat)) {
    // Handle {{ key }} with optional whitespace
    const pattern = new RegExp(`\\{\\{\\s*${escapeRegex(key)}\\s*\\}\\}`, "g");
    result = result.replace(pattern, value);
  }

  return result;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// File watcher with hot-reload
// ---------------------------------------------------------------------------

export type WorkflowChangeCallback = (config: WorkflowConfig, err?: Error) => void;

export function watchWorkflow(
  filePath: string,
  callback: WorkflowChangeCallback
): fs.FSWatcher {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const watcher = fs.watch(filePath, () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      try {
        const config = parseWorkflow(filePath);
        callback(config);
      } catch (err) {
        callback({} as WorkflowConfig, err as Error);
      }
    }, 200);
  });

  return watcher;
}
