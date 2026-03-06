/**
 * worker.ts — The executor
 * Creates an isolated git worktree, runs hooks, spawns Claude Code,
 * and handles PR creation + Linear commenting on success.
 */

import * as child_process from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { WorkflowConfig, renderTemplate, TemplateVars } from "./workflow.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LinearIssue {
  id: string;
  identifier: string;   // e.g. "MAG-42"
  title: string;
  description: string;
  url: string;
  priority: number;
  state: { name: string; id: string };
  labels: { nodes: Array<{ name: string }> };
  relations?: { nodes: Array<{ type: string; relatedIssue: { id: string; state: { name: string } } }> };
}

export type WorkerStatus = "running" | "success" | "failed" | "cancelled";

export interface WorkerResult {
  status: WorkerStatus;
  prUrl?: string;
  errorContext?: string;
  exitCode?: number;
}

// ---------------------------------------------------------------------------
// Logging helper
// ---------------------------------------------------------------------------

function log(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), event, ...data }));
}

// ---------------------------------------------------------------------------
// Shell helper — promisified exec
// ---------------------------------------------------------------------------

function shell(
  cmd: string,
  cwd: string,
  env?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    child_process.exec(
      cmd,
      { cwd, env: { ...process.env, ...env }, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stdout, stderr }));
        } else {
          resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        }
      }
    );
  });
}

// ---------------------------------------------------------------------------
// Sanitize a string for use in branch/directory names
// ---------------------------------------------------------------------------

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

// ---------------------------------------------------------------------------
// Expand ~ in paths
// ---------------------------------------------------------------------------

function expandHome(p: string): string {
  if (p.startsWith("~/")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

// ---------------------------------------------------------------------------
// Worker class
// ---------------------------------------------------------------------------

export class Worker {
  private config: WorkflowConfig;
  private issue: LinearIssue;
  private attempt: number;
  private worktreePath: string;
  private branchName: string;
  private claudeProc: child_process.ChildProcess | null = null;
  private cancelled = false;
  private outputLines: string[] = [];

  constructor(config: WorkflowConfig, issue: LinearIssue, attempt = 1) {
    this.config = config;
    this.issue = issue;
    this.attempt = attempt;

    const worktreeRoot = expandHome(config.workspace.root);
    const slug = slugify(issue.title);
    const dirName = `${issue.identifier.toLowerCase()}-${slug}`;
    this.worktreePath = path.join(worktreeRoot, dirName);
    this.branchName = `symphony/${issue.identifier}-${slug}`;
  }

  /** Cancel a running agent */
  cancel(): void {
    this.cancelled = true;
    if (this.claudeProc) {
      log("worker:cancel", { ticketId: this.issue.id, identifier: this.issue.identifier });
      this.claudeProc.kill("SIGTERM");
      setTimeout(() => this.claudeProc?.kill("SIGKILL"), 5000);
    }
  }

  /** Main run method — returns a WorkerResult */
  async run(): Promise<WorkerResult> {
    const repoPath = expandHome(this.config.workspace.repo);

    try {
      // 1. Create worktree
      await this.createWorktree(repoPath);
      if (this.cancelled) return { status: "cancelled" };

      // 2. Run after_create hook
      if (this.config.hooks.after_create) {
        await this.runHook("after_create", this.config.hooks.after_create);
      }
      if (this.cancelled) return { status: "cancelled" };

      // 3. Run before_run hook
      if (this.config.hooks.before_run) {
        await this.runHook("before_run", this.config.hooks.before_run);
      }
      if (this.cancelled) return { status: "cancelled" };

      // 4. Run Claude Code
      const result = await this.runClaude();
      if (this.cancelled) return { status: "cancelled" };

      if (result.exitCode !== 0) {
        const errorContext = this.outputLines.slice(-50).join("\n");
        log("worker:claude_failed", {
          ticketId: this.issue.id,
          identifier: this.issue.identifier,
          exitCode: result.exitCode,
        });
        return { status: "failed", exitCode: result.exitCode, errorContext };
      }

      // 5. Check for BLOCKED.md
      const blockedPath = path.join(this.worktreePath, "BLOCKED.md");
      if (fs.existsSync(blockedPath)) {
        const reason = fs.readFileSync(blockedPath, "utf-8");
        log("worker:blocked", { ticketId: this.issue.id, identifier: this.issue.identifier, reason });
        return { status: "failed", errorContext: `Agent is blocked:\n${reason}` };
      }

      // 6. Commit, push, open PR
      const prUrl = await this.publishWork();

      log("worker:success", {
        ticketId: this.issue.id,
        identifier: this.issue.identifier,
        prUrl,
      });

      return { status: "success", prUrl };
    } catch (err) {
      const errorContext = err instanceof Error ? err.message : String(err);
      log("worker:error", { ticketId: this.issue.id, identifier: this.issue.identifier, error: errorContext });
      return { status: "failed", errorContext };
    } finally {
      // Optionally clean up worktree on terminal state
      // (leave in place for now — useful for debugging)
    }
  }

  // ---------------------------------------------------------------------------
  // Step: create git worktree
  // ---------------------------------------------------------------------------

  private async createWorktree(repoPath: string): Promise<void> {
    // Ensure worktree root exists
    const worktreeRoot = expandHome(this.config.workspace.root);
    fs.mkdirSync(worktreeRoot, { recursive: true });

    // If worktree already exists (reconciliation case), use it
    if (fs.existsSync(this.worktreePath)) {
      log("worker:worktree_exists", {
        ticketId: this.issue.id,
        path: this.worktreePath,
      });
      return;
    }

    // Create the branch if it doesn't exist, then create worktree
    try {
      // Try to add worktree with new branch from main
      await shell(
        `git worktree add -b "${this.branchName}" "${this.worktreePath}" origin/main 2>/dev/null || ` +
        `git worktree add -b "${this.branchName}" "${this.worktreePath}" main`,
        repoPath
      );
    } catch {
      // Branch may already exist — try checking it out directly
      await shell(
        `git worktree add "${this.worktreePath}" "${this.branchName}"`,
        repoPath
      );
    }

    log("worker:worktree_created", {
      ticketId: this.issue.id,
      identifier: this.issue.identifier,
      path: this.worktreePath,
      branch: this.branchName,
    });
  }

  // ---------------------------------------------------------------------------
  // Step: run a shell hook
  // ---------------------------------------------------------------------------

  private async runHook(name: string, script: string): Promise<void> {
    log("worker:hook_start", { ticketId: this.issue.id, hook: name });
    try {
      await shell(`bash -c ${JSON.stringify(script)}`, this.worktreePath);
      log("worker:hook_done", { ticketId: this.issue.id, hook: name });
    } catch (err) {
      // Hooks are best-effort; log but don't abort
      log("worker:hook_warn", {
        ticketId: this.issue.id,
        hook: name,
        error: (err as Error).message,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Step: spawn Claude Code and stream output
  // ---------------------------------------------------------------------------

  private async runClaude(): Promise<{ exitCode: number }> {
    const vars: TemplateVars = {
      issue: {
        identifier: this.issue.identifier,
        title: this.issue.title,
        description: this.issue.description ?? "",
        url: this.issue.url,
      },
      attempt: this.attempt,
    };

    const prompt = renderTemplate(this.config.promptTemplate, vars);
    const agentCommand = this.config.agent.command;
    const outputFormat = this.config.agent.output_format;
    const timeoutMs = this.config.agent.turn_timeout_ms;

    // Build command: split command string, then add remaining args
    const [bin, ...baseArgs] = agentCommand.split(/\s+/);
    const args = [
      ...baseArgs,
      "--output-format", outputFormat,
      "-p", prompt,
    ];

    log("worker:claude_start", {
      ticketId: this.issue.id,
      identifier: this.issue.identifier,
      attempt: this.attempt,
      bin,
    });

    return new Promise((resolve) => {
      this.claudeProc = child_process.spawn(bin, args, {
        cwd: this.worktreePath,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });

      let lineBuffer = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        log("worker:timeout", { ticketId: this.issue.id, timeoutMs });
        this.claudeProc?.kill("SIGTERM");
        setTimeout(() => this.claudeProc?.kill("SIGKILL"), 5000);
      }, timeoutMs);

      const processLine = (line: string) => {
        if (!line.trim()) return;
        this.outputLines.push(line);
        // Keep last 200 lines in memory
        if (this.outputLines.length > 200) this.outputLines.shift();

        // Parse stream-json events for progress tracking
        if (outputFormat === "stream-json") {
          try {
            const event = JSON.parse(line) as { type: string; [k: string]: unknown };
            if (event.type === "assistant") {
              // Content block — extract text for logging
              const content = event.message as { content?: Array<{ type: string; text?: string }> };
              const text = content?.content
                ?.filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("")
                .slice(0, 120);
              if (text) {
                log("worker:claude_progress", {
                  ticketId: this.issue.id,
                  text,
                });
              }
            } else if (event.type === "result") {
              log("worker:claude_result", {
                ticketId: this.issue.id,
                subtype: event.subtype,
              });
            }
          } catch {
            // Not JSON — raw output line
          }
        }
      };

      this.claudeProc.stdout?.on("data", (chunk: Buffer) => {
        lineBuffer += chunk.toString();
        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      });

      this.claudeProc.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString().trim();
        if (text) {
          log("worker:claude_stderr", { ticketId: this.issue.id, text: text.slice(0, 200) });
        }
      });

      this.claudeProc.on("close", (code) => {
        clearTimeout(timer);
        const exitCode = timedOut ? 124 : (code ?? 1);
        log("worker:claude_exit", { ticketId: this.issue.id, exitCode });
        this.claudeProc = null;
        resolve({ exitCode });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Step: git commit, push, open PR, comment on Linear
  // ---------------------------------------------------------------------------

  private async publishWork(): Promise<string> {
    // Check if there are any changes to commit
    const { stdout: statusOut } = await shell("git status --porcelain", this.worktreePath);

    if (statusOut.trim()) {
      await shell("git add -A", this.worktreePath);
      const commitMsg = `${this.issue.identifier}: ${this.issue.title}\n\nImplemented by Claude Code via Kirvo Symphony.`;
      await shell(`git commit -m ${JSON.stringify(commitMsg)}`, this.worktreePath);
      log("worker:committed", { ticketId: this.issue.id, branch: this.branchName });
    } else {
      log("worker:no_changes", { ticketId: this.issue.id });
    }

    // Push
    await shell(`git push -u origin "${this.branchName}"`, this.worktreePath);
    log("worker:pushed", { ticketId: this.issue.id, branch: this.branchName });

    // Open PR via gh CLI
    const prTitle = `${this.issue.identifier}: ${this.issue.title}`;
    const prBody = `Resolves ${this.issue.identifier}\n\nAutomatically implemented by [Kirvo Symphony](https://github.com/magichz/kirvo-symphony).\n\nLinear: ${this.issue.url}`;

    const { stdout: prOut } = await shell(
      `gh pr create --title ${JSON.stringify(prTitle)} --body ${JSON.stringify(prBody)} --head "${this.branchName}" 2>&1 || true`,
      this.worktreePath
    );

    // Extract PR URL from gh output (e.g. https://github.com/...)
    const urlMatch = prOut.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
    const prUrl = urlMatch ? urlMatch[0] : prOut.trim();

    log("worker:pr_created", { ticketId: this.issue.id, prUrl });

    return prUrl;
  }

  // ---------------------------------------------------------------------------
  // Getters
  // ---------------------------------------------------------------------------

  get worktree(): string {
    return this.worktreePath;
  }

  get branch(): string {
    return this.branchName;
  }
}
