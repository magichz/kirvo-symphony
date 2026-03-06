---
tracker:
  kind: linear
  api_key: $LINEAR_API_KEY
  team_id: 3fa5221f-ecb0-402e-9417-a85a0fba4c4c
  project_slug: startup-mvp
  active_states: [Todo]
  terminal_states: [Done, Cancelled, Canceled]
  dispatch_label: symphony
polling:
  interval_ms: 30000
workspace:
  root: ~/projects/seelo-worktrees
  repo: ~/projects/seelo
agent:
  max_concurrent: 3
  command: claude --model claude-sonnet-4-20250514 --dangerously-skip-permissions
  output_format: stream-json
  turn_timeout_ms: 1800000
  max_retries: 2
  max_retry_backoff_ms: 300000
hooks:
  after_create: |
    if [ -f worker/package.json ]; then cd worker && npm install --silent; fi
    if [ -f pwa/package.json ]; then cd pwa && npm install --silent; fi
  before_run: |
    git fetch origin main && git rebase origin/main || git rebase --abort
---
You are an expert software engineer working on {{ issue.identifier }}: {{ issue.title }}

## Task
{{ issue.description }}

## Rules
- You are in an isolated git worktree. Work freely.
- Write clean, well-tested code following existing patterns in the codebase.
- Run existing tests to make sure nothing breaks.
- When done, ensure all changes are committed with a clear commit message referencing {{ issue.identifier }}.
- If you are blocked or need clarification, create a file called BLOCKED.md explaining why, then exit.

## Context
- This is a Cloudflare Workers + Vanilla JS PWA (wallpaper app)
- Worker code in /worker, PWA code in /pwa
- Use existing code patterns — don't introduce new frameworks
