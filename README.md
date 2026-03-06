# Kirvo Symphony 🎼

An autonomous TypeScript daemon that polls [Linear](https://linear.app) for tickets labelled `symphony` and dispatches [Claude Code](https://docs.anthropic.com/en/docs/claude-code) agents to implement them — each in an isolated git worktree.

```
Linear (Todo + label:symphony)
        │
        ▼
  Orchestrator polls every 30s
        │
        ├─ priority sort
        ├─ blocker check
        └─ dispatch (max 3 concurrent)
              │
              ▼
           Worker
              │
              ├─ git worktree create
              ├─ hooks: npm install, git rebase
              ├─ spawn: claude --output-format stream-json
              ├─ parse stream events (progress tracking)
              └─ on success: commit → push → gh pr create → Linear comment
```

## Architecture

| File | Purpose |
|------|---------|
| `src/orchestrator.ts` | Poll Linear, dispatch workers, manage state, retry/backoff |
| `src/worker.ts` | Worktree setup, hooks, Claude Code execution, PR creation |
| `src/workflow.ts` | WORKFLOW.md parser, template renderer, hot-reload |
| `src/index.ts` | CLI entry point, signal handling |
| `WORKFLOW.md` | Your workflow config + agent prompt template |

## Requirements

- Node.js 18+
- `tsx` (installed automatically via devDependencies)
- `git` with worktree support
- `gh` CLI — authenticated (`gh auth login`)
- `claude` CLI — Claude Code installed and authenticated
- A Linear account with an API key

## Setup

```bash
git clone https://github.com/magichz/kirvo-symphony
cd kirvo-symphony
npm install
```

Set your Linear API key:

```bash
export LINEAR_API_KEY=lin_api_xxxx
```

Or put it in a `.env` file and load it before starting.

## Configuration — WORKFLOW.md

The `WORKFLOW.md` file has two sections separated by YAML frontmatter delimiters:

1. **YAML frontmatter** (`---`) — daemon config
2. **Markdown body** — the prompt template sent to Claude Code

### Frontmatter fields

```yaml
tracker:
  kind: linear                          # only linear for now
  api_key: $LINEAR_API_KEY              # env var reference or literal key
  team_id: <your-team-uuid>
  project_slug: startup-mvp            # informational
  active_states: [Todo]                 # states to poll for dispatch
  terminal_states: [Done, Cancelled]    # states that mean "done"
  dispatch_label: symphony              # label that opts a ticket in

polling:
  interval_ms: 30000                    # how often to poll Linear

workspace:
  root: ~/projects/seelo-worktrees      # where to create git worktrees
  repo: ~/projects/seelo                # the base git repository

agent:
  max_concurrent: 3                     # max simultaneous Claude agents
  command: claude --model claude-sonnet-4-20250514 --dangerously-skip-permissions
  output_format: stream-json            # claude output format
  turn_timeout_ms: 1800000             # 30 minute per-ticket timeout
  max_retries: 2                        # retry attempts on failure
  max_retry_backoff_ms: 300000         # max backoff cap (5 min)

hooks:
  after_create: |                       # runs after worktree is created
    npm install --silent
  before_run: |                         # runs before claude is spawned
    git fetch origin main && git rebase origin/main || git rebase --abort
```

### Prompt template variables

The markdown body supports mustache-style template variables:

| Variable | Description |
|----------|-------------|
| `{{ issue.identifier }}` | Linear identifier, e.g. `MAG-42` |
| `{{ issue.title }}` | Issue title |
| `{{ issue.description }}` | Issue description (markdown) |
| `{{ issue.url }}` | Linear issue URL |
| `{{ attempt }}` | Current attempt number (1-indexed) |

## Running

```bash
# Normal mode — polls and dispatches agents
npm start

# Dry-run — polls and logs what WOULD be dispatched, no agents spawned
npm run start:dry

# Custom workflow file
npx tsx src/index.ts --workflow /path/to/WORKFLOW.md

# Watch mode (restarts on code change, for development)
npm run dev
```

## Ticket labelling

To queue a ticket for Symphony, add the `symphony` label (configurable via `dispatch_label`) to any Linear ticket in `Todo` state. Symphony will:

1. Detect it on the next poll
2. Move it to **In Progress**
3. Create an isolated git worktree at `~/projects/seelo-worktrees/<identifier>-<slug>/`
4. Run `after_create` hooks (npm install etc.)
5. Run `before_run` hooks (git rebase)
6. Spawn Claude Code with your rendered prompt
7. On success: commit → push → `gh pr create` → comment on Linear ticket with PR link → move to **In Review**
8. On failure: exponential backoff retry (up to `max_retries` attempts), then comment + leave in Todo

## State machine

```
[Todo + label:symphony]
        │ dispatch
        ▼
  [In Progress]
        │
        ├─ success ──► [In Review] + PR comment
        │
        ├─ failure (retries left) ──► [Todo] (retry after backoff)
        │
        └─ failure (max retries) ──► [Todo] + failure comment
```

External state changes (e.g. manually cancelling a ticket in Linear) are detected on the next poll and will kill the running agent.

## Logging

All output is structured JSON lines (NDJSON):

```json
{"timestamp":"2024-01-01T00:00:00.000Z","event":"orchestrator:dispatch","ticketId":"abc","identifier":"MAG-42","title":"Add dark mode","attempt":1}
{"timestamp":"2024-01-01T00:01:30.000Z","event":"worker:pr_created","ticketId":"abc","prUrl":"https://github.com/..."}
```

Pipe to `jq` for readable output:

```bash
npm start | jq -r '[.timestamp, .event, (.identifier // "")] | @tsv'
```

## Blocking

If Claude is stuck or needs clarification, it should create a `BLOCKED.md` file in the worktree root explaining why, then exit. Symphony will detect this and mark the ticket as failed (with the blocked reason in a Linear comment).

## Development

```bash
# Type check only
npm run build

# Run with auto-restart
npm run dev
```

## File structure

```
kirvo-symphony/
├── src/
│   ├── index.ts         # CLI entry point
│   ├── orchestrator.ts  # Poll + dispatch loop
│   ├── worker.ts        # Worktree + Claude execution
│   └── workflow.ts      # Config parser + template renderer
├── WORKFLOW.md          # Your config (gitignored if contains secrets)
├── package.json
├── tsconfig.json
└── README.md
```

## License

MIT
