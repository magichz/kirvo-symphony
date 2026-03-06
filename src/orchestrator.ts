/**
 * orchestrator.ts — The brain
 * Polls Linear for tickets, dispatches workers, manages state transitions,
 * and handles retry / cancellation / graceful shutdown.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { WorkflowConfig } from "./workflow.js";
import { Worker, LinearIssue, WorkerResult } from "./worker.js";

// ---------------------------------------------------------------------------
// Linear GraphQL client
// ---------------------------------------------------------------------------

async function linearQuery<T = unknown>(
  apiKey: string,
  query: string,
  variables: Record<string, unknown> = {}
): Promise<T> {
  const response = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(`Linear API HTTP ${response.status}: ${await response.text()}`);
  }

  const json = (await response.json()) as { data?: T; errors?: Array<{ message: string }> };

  if (json.errors?.length) {
    throw new Error(`Linear API error: ${json.errors.map((e) => e.message).join(", ")}`);
  }

  return json.data as T;
}

// ---------------------------------------------------------------------------
// Linear queries
// ---------------------------------------------------------------------------

const ISSUES_QUERY = `
  query IssuesForDispatch($teamId: String!, $labelName: String!) {
    issues(
      filter: {
        team: { id: { eq: $teamId } }
        labels: { name: { eq: $labelName } }
        state: { type: { in: ["unstarted", "backlog"] } }
      }
      orderBy: priority
    ) {
      nodes {
        id
        identifier
        title
        description
        url
        priority
        state { id name type }
        labels { nodes { id name } }
        relations {
          nodes {
            type
            relatedIssue { id state { name type } }
          }
        }
      }
    }
  }
`;

const UPDATE_STATE_MUTATION = `
  mutation UpdateIssueState($issueId: String!, $stateId: String!) {
    issueUpdate(id: $issueId, input: { stateId: $stateId }) {
      success
      issue { id identifier state { name } }
    }
  }
`;

const CREATE_COMMENT_MUTATION = `
  mutation CreateComment($issueId: String!, $body: String!) {
    commentCreate(input: { issueId: $issueId, body: $body }) {
      success
    }
  }
`;

const TEAM_STATES_QUERY = `
  query TeamStates($teamId: String!) {
    team(id: $teamId) {
      states { nodes { id name type } }
    }
  }
`;

const ISSUE_STATE_QUERY = `
  query IssueState($issueId: String!) {
    issue(id: $issueId) {
      id
      state { id name type }
    }
  }
`;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function log(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), event, ...data }));
}

// ---------------------------------------------------------------------------
// Task state machine
// ---------------------------------------------------------------------------

export type TaskPhase = "pending" | "running" | "retry" | "success" | "failed" | "cancelled";

interface TaskState {
  issue: LinearIssue;
  phase: TaskPhase;
  attempts: number;
  worker?: Worker;
  retryAt?: number;
  lastError?: string;
  prUrl?: string;
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export class Orchestrator {
  private config: WorkflowConfig;
  private dryRun: boolean;

  /** ticketId → TaskState */
  private tasks = new Map<string, TaskState>();

  /** Linear state name → state id */
  private stateIds = new Map<string, string>();

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private shutdownRequested = false;

  constructor(config: WorkflowConfig, dryRun = false) {
    this.config = config;
    this.dryRun = dryRun;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    this.running = true;
    log("orchestrator:start", {
      dryRun: this.dryRun,
      teamId: this.config.tracker.team_id,
      dispatchLabel: this.config.tracker.dispatch_label,
      maxConcurrent: this.config.agent.max_concurrent,
      pollIntervalMs: this.config.polling.interval_ms,
    });

    // Load Linear state IDs
    await this.loadStateIds();

    // Reconcile existing worktrees
    await this.reconcile();

    // Start poll loop
    await this.poll();
    this.pollTimer = setInterval(() => {
      this.poll().catch((err) => {
        log("orchestrator:poll_error", { error: String(err) });
      });
    }, this.config.polling.interval_ms);
  }

  async stop(): Promise<void> {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;
    log("orchestrator:stopping");

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    // Cancel all running workers
    const runningTasks = [...this.tasks.values()].filter((t) => t.phase === "running");
    for (const task of runningTasks) {
      log("orchestrator:cancel_on_shutdown", { ticketId: task.issue.id });
      task.worker?.cancel();
      task.phase = "cancelled";

      // Best-effort Linear state update
      if (!this.dryRun) {
        await this.updateLinearState(task.issue.id, "Todo").catch(() => {});
      }
    }

    this.running = false;
    log("orchestrator:stopped");
  }

  /** Hot-reload config without stopping */
  updateConfig(config: WorkflowConfig): void {
    this.config = config;
    log("orchestrator:config_reloaded");
  }

  // ---------------------------------------------------------------------------
  // Load Linear workflow states
  // ---------------------------------------------------------------------------

  private async loadStateIds(): Promise<void> {
    if (this.dryRun) return;
    try {
      const data = await linearQuery<{
        team: { states: { nodes: Array<{ id: string; name: string; type: string }> } };
      }>(this.config.tracker.api_key, TEAM_STATES_QUERY, {
        teamId: this.config.tracker.team_id,
      });

      for (const state of data.team.states.nodes) {
        this.stateIds.set(state.name, state.id);
      }

      log("orchestrator:states_loaded", { states: [...this.stateIds.keys()] });
    } catch (err) {
      log("orchestrator:states_load_error", { error: String(err) });
    }
  }

  // ---------------------------------------------------------------------------
  // Reconciliation on startup
  // ---------------------------------------------------------------------------

  private async reconcile(): Promise<void> {
    const worktreeRoot = expandHome(this.config.workspace.root);
    if (!fs.existsSync(worktreeRoot)) {
      log("orchestrator:reconcile_skip", { reason: "worktree root does not exist" });
      return;
    }

    const dirs = fs.readdirSync(worktreeRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    log("orchestrator:reconcile_start", { worktreeRoot, found: dirs.length });

    // For now, just log what we find — full reconciliation would cross-ref with Linear
    for (const dir of dirs) {
      log("orchestrator:reconcile_found", { dir });
    }
  }

  // ---------------------------------------------------------------------------
  // Main poll loop
  // ---------------------------------------------------------------------------

  private async poll(): Promise<void> {
    if (this.shutdownRequested) return;

    // Process retries
    await this.processRetries();

    // Count running slots
    const runningCount = [...this.tasks.values()].filter((t) => t.phase === "running").length;
    const available = this.config.agent.max_concurrent - runningCount;

    if (available <= 0) {
      log("orchestrator:poll_skip", { reason: "max_concurrent reached", runningCount });

      // Still check for cancellations on running tickets
      await this.checkRunningTickets();
      return;
    }

    // Fetch tickets from Linear
    let issues: LinearIssue[] = [];
    if (!this.dryRun) {
      try {
        const data = await linearQuery<{ issues: { nodes: LinearIssue[] } }>(
          this.config.tracker.api_key,
          ISSUES_QUERY,
          {
            teamId: this.config.tracker.team_id,
            labelName: this.config.tracker.dispatch_label,
          }
        );
        issues = data.issues.nodes;
      } catch (err) {
        log("orchestrator:fetch_error", { error: String(err) });
        return;
      }
    } else {
      log("orchestrator:dry_run_poll");
    }

    // Filter to active states only
    const activeStateNames = new Set(this.config.tracker.active_states.map((s) => s.toLowerCase()));
    const eligible = issues.filter((issue) => {
      const stateName = issue.state.name.toLowerCase();
      return activeStateNames.has(stateName);
    });

    log("orchestrator:poll", { total: issues.length, eligible: eligible.length });

    // Dispatch up to `available` tickets
    let dispatched = 0;
    for (const issue of eligible) {
      if (dispatched >= available) break;
      if (this.shouldSkip(issue)) continue;

      dispatched++;
      await this.dispatch(issue);
    }

    // Check running tickets for external state changes
    await this.checkRunningTickets();
  }

  // ---------------------------------------------------------------------------
  // Decide whether to skip a ticket
  // ---------------------------------------------------------------------------

  private shouldSkip(issue: LinearIssue): boolean {
    const existing = this.tasks.get(issue.id);

    // Already in a terminal or running state
    if (existing) {
      if (["running", "success", "failed", "cancelled"].includes(existing.phase)) {
        return true;
      }
      // Retry is handled by processRetries — skip here
      if (existing.phase === "retry") return true;
    }

    // Check blockers (blocked_by relations where the related issue is not terminal)
    if (issue.relations?.nodes) {
      const terminalTypes = new Set(
        this.config.tracker.terminal_states.map((s) => s.toLowerCase())
      );
      const blocked = issue.relations.nodes.some((rel) => {
        // Linear uses "blocks" / "blocked_by" type names
        if (rel.type === "blocks") return false;
        const relState = rel.relatedIssue.state.name.toLowerCase();
        return !terminalTypes.has(relState);
      });
      if (blocked) {
        log("orchestrator:skip_blocked", { ticketId: issue.id, identifier: issue.identifier });
        return true;
      }
    }

    return false;
  }

  // ---------------------------------------------------------------------------
  // Dispatch a ticket
  // ---------------------------------------------------------------------------

  private async dispatch(issue: LinearIssue): Promise<void> {
    const existing = this.tasks.get(issue.id);
    const attempt = existing ? existing.attempts + 1 : 1;

    log("orchestrator:dispatch", {
      ticketId: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      attempt,
      dryRun: this.dryRun,
    });

    if (this.dryRun) {
      log("orchestrator:dry_run_would_dispatch", { identifier: issue.identifier });
      return;
    }

    // Move to In Progress
    await this.updateLinearState(issue.id, "In Progress");

    const worker = new Worker(this.config, issue, attempt);

    const taskState: TaskState = {
      issue,
      phase: "running",
      attempts: attempt,
      worker,
    };
    this.tasks.set(issue.id, taskState);

    // Run worker asynchronously
    worker.run().then((result) => {
      this.handleWorkerResult(issue, taskState, result);
    }).catch((err) => {
      this.handleWorkerResult(issue, taskState, {
        status: "failed",
        errorContext: String(err),
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Handle worker completion
  // ---------------------------------------------------------------------------

  private async handleWorkerResult(
    issue: LinearIssue,
    taskState: TaskState,
    result: WorkerResult
  ): Promise<void> {
    const { status, prUrl, errorContext, exitCode } = result;

    log("orchestrator:worker_done", {
      ticketId: issue.id,
      identifier: issue.identifier,
      status,
      exitCode,
      prUrl,
    });

    if (status === "success") {
      taskState.phase = "success";
      taskState.prUrl = prUrl;

      // Move to "In Review"
      await this.updateLinearState(issue.id, "In Review").catch(() => {});

      // Comment with PR link
      if (prUrl) {
        const body = `✅ Kirvo Symphony completed this ticket.\n\n🔗 Pull Request: ${prUrl}`;
        await this.commentOnIssue(issue.id, body).catch(() => {});
      }
    } else if (status === "cancelled") {
      taskState.phase = "cancelled";
    } else {
      // Failed
      taskState.lastError = errorContext;

      const maxRetries = this.config.agent.max_retries;
      if (taskState.attempts < maxRetries + 1) {
        // Schedule retry with exponential backoff
        const backoffMs = Math.min(
          1000 * Math.pow(2, taskState.attempts - 1),
          this.config.agent.max_retry_backoff_ms
        );
        taskState.phase = "retry";
        taskState.retryAt = Date.now() + backoffMs;

        log("orchestrator:retry_scheduled", {
          ticketId: issue.id,
          identifier: issue.identifier,
          attempt: taskState.attempts,
          retryInMs: backoffMs,
        });

        // Move back to Todo
        await this.updateLinearState(issue.id, "Todo").catch(() => {});
      } else {
        taskState.phase = "failed";
        log("orchestrator:max_retries_exceeded", {
          ticketId: issue.id,
          identifier: issue.identifier,
        });

        // Comment with failure reason
        const body = `❌ Kirvo Symphony failed to implement this ticket after ${taskState.attempts} attempt(s).\n\n\`\`\`\n${(errorContext ?? "").slice(0, 500)}\n\`\`\``;
        await this.commentOnIssue(issue.id, body).catch(() => {});

        // Move to Todo so a human can pick it up
        await this.updateLinearState(issue.id, "Todo").catch(() => {});
      }
    }

    // Clear worker reference
    taskState.worker = undefined;
  }

  // ---------------------------------------------------------------------------
  // Process scheduled retries
  // ---------------------------------------------------------------------------

  private async processRetries(): Promise<void> {
    const now = Date.now();
    const retryTasks = [...this.tasks.values()].filter(
      (t) => t.phase === "retry" && (t.retryAt ?? 0) <= now
    );

    for (const task of retryTasks) {
      log("orchestrator:retry_fire", {
        ticketId: task.issue.id,
        identifier: task.issue.identifier,
        attempt: task.attempts + 1,
      });
      await this.dispatch(task.issue);
    }
  }

  // ---------------------------------------------------------------------------
  // Check running tickets for external Linear state changes
  // ---------------------------------------------------------------------------

  private async checkRunningTickets(): Promise<void> {
    if (this.dryRun) return;

    const terminalStates = new Set(
      this.config.tracker.terminal_states.map((s) => s.toLowerCase())
    );
    const runningTasks = [...this.tasks.values()].filter((t) => t.phase === "running");

    for (const task of runningTasks) {
      try {
        const data = await linearQuery<{ issue: { id: string; state: { id: string; name: string } } }>(
          this.config.tracker.api_key,
          ISSUE_STATE_QUERY,
          { issueId: task.issue.id }
        );

        const currentState = data.issue.state.name.toLowerCase();
        if (terminalStates.has(currentState)) {
          log("orchestrator:external_cancel", {
            ticketId: task.issue.id,
            identifier: task.issue.identifier,
            state: data.issue.state.name,
          });
          task.worker?.cancel();
          task.phase = "cancelled";
        }
      } catch {
        // Best-effort — don't crash the loop
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Linear helpers
  // ---------------------------------------------------------------------------

  private async updateLinearState(issueId: string, stateName: string): Promise<void> {
    const stateId = this.stateIds.get(stateName);
    if (!stateId) {
      log("orchestrator:state_not_found", { stateName });
      return;
    }

    await linearQuery(this.config.tracker.api_key, UPDATE_STATE_MUTATION, {
      issueId,
      stateId,
    });

    log("orchestrator:state_updated", { issueId, stateName });
  }

  private async commentOnIssue(issueId: string, body: string): Promise<void> {
    await linearQuery(this.config.tracker.api_key, CREATE_COMMENT_MUTATION, {
      issueId,
      body,
    });
    log("orchestrator:commented", { issueId });
  }
}

// ---------------------------------------------------------------------------
// Path helper
// ---------------------------------------------------------------------------

function expandHome(p: string): string {
  if (p.startsWith("~/")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}
