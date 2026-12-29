# rotscope

**Context Window DevTools for AI coding agents — see context rot before your agent does.**

[![CI](https://github.com/Ulas-Dursun/rotscope/actions/workflows/ci.yml/badge.svg)](https://github.com/Ulas-Dursun/rotscope/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/rotscope?color=cb3837&logo=npm)](https://www.npmjs.com/package/rotscope)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-00b4d8)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**English** · [Türkçe](./README.tr.md)

`rotscope` is a zero-dependency, 100% offline **CLI, live statusline, MCP server, and interactive side-pane MCP App dashboard** for `Claude Code`, `Codex CLI`, `Gemini CLI`, and `Google Antigravity`. In one command, it pinpoints **Signal Ratio %**, duplicate file reads, oversized tool output bloat, KV-cache efficiency, subagent token rollups, and generates copy-ready lossless `/compact` plans.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-dark.svg">
  <img alt="rotscope — CLI overview, live statusline, and interactive MCP App side-pane dashboard" src="./docs/assets/hero-light.svg">
</picture>

**Contents:** [Quick Start](#quick-start) · [Live Statusline](#live-statusline-5-second-setup) · [MCP & Side-Pane UI](#in-app-mcp--plugin-setup-claude-code--cursor--windsurf--antigravity) · [Why Context Rot](#why-context-rot-matters) · [Commands & Flags](#commands--flags) · [Signal Ratio](#how-signal-ratio-works) · [Supported Agents](#supported-agents)

> **Built to pair with context-saving plugins:** Tools like `context-mode` keep noisy tool outputs out of context; `rotscope` acts as your **Context Window DevTools / Lighthouse** — auditing every session across all 4 coding agents to prove what is wasting tokens, track KV-cache hits, enforce CI gates, and tell you *when* to `/compact`.

## Quick Start

Run instantly with `npx` (requires Node.js >= 20, zero install):

```bash
npx rotscope@0.3.1
```

Or install directly as a **Claude Code Plugin** (MCP server + Agent Skill):

```bash
claude plugin marketplace add Ulas-Dursun/rotscope
claude plugin install rotscope@rotscope
```

Inspect a specific session for forensic blame and a copy-ready `/compact` prompt:

```bash
npx rotscope@0.3.1 session cc41f900
```

## Live Statusline (5-Second Setup)

Pin live context-rot telemetry right inside **Claude Code**, `tmux`, or your shell prompt with `rotscope statusline`:

```text
🟢 SMART 82% sig · 34K/200K · 94% cache
🔴 ROT 29% sig · 3 dup reads · 24K waste → /compact
```

Add `statusLine` to `~/.claude/settings.json` (when Claude Code pipes session JSON on stdin, `rotscope` analyzes that exact `transcript_path` directly; otherwise it inspects your most recent session):

```json
{
  "statusLine": {
    "type": "command",
    "command": "npx -y rotscope@0.3.1 statusline"
  }
}
```

> **Tip:** Install globally once (`npm i -g rotscope`) and set `"command": "rotscope statusline"` for instant sub-25ms refreshes. Pass `--no-color` for plain-text bars.

## In-App MCP & Plugin Setup (Claude Code · Cursor · Windsurf · Antigravity)

Let your coding agent audit its own context health and generate lossless `/compact` checkpoints mid-session via the built-in zero-dependency MCP server (`npx rotscope@0.3.1 mcp`):

**Claude Code (1-liner):**

```bash
claude mcp add rotscope -- npx -y rotscope@0.3.1 mcp
```

**Cursor / Windsurf / Antigravity (`mcp_config.json` / `mcp.json`):**

```json
{
  "mcpServers": {
    "rotscope": {
      "command": "npx",
      "args": ["-y", "rotscope@0.3.1", "mcp"]
    }
  }
}
```

Once connected, ask your agent in plain English at any point during a coding session:

- *"Open the Rotscope Context Rot dashboard."* → calls `open_rotscope_dashboard` (opens the interactive side-pane MCP App UI in Antigravity and MCP-App-compatible IDEs!)
- *"How is my context window doing? Check my context rot."* → calls `check_context_health`
- *"Give me a lossless `/compact` prompt before we start the next feature."* → calls `get_compact_plan`
- *"List my recent coding sessions and flag where tokens were wasted."* → calls `list_recent_sessions`

### Interactive Side-Pane MCP App Dashboard (`ui://rotscope/dashboard.html`)

In **Google Antigravity** (via the side-pane `+` menu, left sidebar, or chat) and any MCP-App-compatible IDE, `open_rotscope_dashboard` launches a zero-dependency, host-theme-aware visual Context Rot dashboard directly inside your editor:

- **Fleet Header**: Live Avg Signal Ratio %, total wasted tokens, scanned session count, agent filter pills (`All`, `Claude`, `Codex`, `Gemini`, `Antigravity`), and instant Refresh.
- **Session Cards**: Clickable cards with Signal Ratio progress bars, Zone badges (`SMART` / `CAUTION` / `ROT` / `CRITICAL`), Context Load, KV-Cache %, and Waste tokens.
- **Forensic Inspector**: Waste breakdown (`Duplicate Reads`, `Tool Output Bloat`, `Stale Churn`), Duplicate File Reads table, Top Bloating Steps, Subagent Token Rollup, and a live `auto`/`low`/`medium`/`high` **Compaction Plan Card** with 1-click **Copy `/compact` Command**.

> **Plugin & Agent Skill Included:** This repo also ships ready-to-load plugin manifests (`plugin.json` + `mcp_config.json` for Antigravity, `.claude-plugin/plugin.json` + `.mcp.json` for Claude Code) and an English Agent Skill (`skills/rotscope/SKILL.md`) teaching agents when to open the dashboard and compact proactively before context rot degrades code quality.

## Example Output

```text
rotscope v0.3.1 — See context rot before your agent does.
Scanned 4 sessions · Avg Signal 64% · 59.3K tokens wasted on duplicate reads & tool bloat

ID        AGENT     ZONE      SIGNAL         CONTEXT               CACHE   WASTE TITLE
────────────────────────────────────────────────────────────────────────────────────────────────────────
ag72b400  antigrav  SMART     ██████░░   79% 33.5K/1.00M (3%)        93%    7.0K Add token-bucket rate limiter…
cx90d120  codex     SMART     ███████░   86% 28.4K/200K (14%)        91%    4.0K Optimize SQLite WAL batching…
gm83c210  gemini    CAUTION   █████░░░   62% 64.0K/1.00M (6%)        84%   24.3K Audit worker pool listeners…
cc41f900  claude    ROT       ██░░░░░░   29% 34.0K/200K (17%)        91%   24.0K Fix intermittent retry timeou…

Inspect a session: rotscope session cc41f900
```

Deep-dive forensics (`npx rotscope@0.3.1 session cc41f900`):

```text
rotscope v0.3.1 · Session Forensics
────────────────────────────────────────────────────────────────────────────────────────
Title:    Fix intermittent retry timeout in src/http/client.ts and verify tests
Session:  cc41f900-1111-4000-8000-000000000001 (claude-code · claude-sonnet-4-20250514)

Signal Ratio:  █████░░░░░░░░░░░  29% signal (71% waste)  [ROT]
Context Load:  34.0K / 200K (17%) · Peak 34.0K
KV-Cache Hit:  91% latest turn (71% cumulative) · Tool Bloat: 100% of non-base
Activity:      1 user turns · 5 assistant steps · 5 tool calls · 0 compactions

Duplicate File Reads
  • client.ts                    3x reads    ~6.0K wasted     /workspace/acme-sdk/src/http/client.ts

Top Bloating Steps
  #2   +20.0K    (58.8%)  Bash: Run full verbose integration suite
  #1   +3.0K     (8.8%)   Read: client.ts

Advisor · Recommended Compaction: MEDIUM
  Context rot detected (29% signal, 71% waste) — prune noisy tool history with a MEDIUM /compact.
  • Duplicate file reads wasted ~6.0K tokens (client.ts (3x, ~6.0K)). Use targeted line offsets/limits in Read calls or pin key module summaries in CLAUDE.md.
  • Tool output consumes 100% of active non-base context (~18.0K oversized bloat). Delegate noisy test suites, repo-wide searches, and log triage to a Task subagent so raw stdout stays out of your main context.

  Suggested command:
  /compact Summarize completed work into concise bullet points: (1) key technical decisions, (2) touched files [client.ts], and (3) remaining tasks. Drop raw Bash and Read outputs.
```

## Why Context Rot Matters

Status bars only tell you whether your prompt fits inside a 200K or 1M token window—not whether the model can still reason reliably over what is inside it.

Research on [**Context Rot** (Chroma, 2025)](https://research.trychroma.com/context-rot) demonstrates that frontier LLM accuracy, multi-hop recall, and instruction adherence degrade steadily as context length and distractor noise grow—long before hitting `100%` of the nominal window. In agentic coding loops, three silent failure modes drive context rot:

1. **Duplicate File Reads**: Re-reading the same 300-line file 3–5 times across edits leaves redundant, conflicting snapshots in prompt history.
2. **Oversized Tool Dumps**: One unfiltered `npm test --verbose`, `git log -p`, or `grep` can inject 20K–80K tokens of stack-trace noise that stays pinned in every subsequent turn.
3. **Uncompacted Long-Tail Churn**: Operating past ~35% of the context window without structured `/compact` checkpoints dilutes attention over active constraints and inflates per-turn latency and billing.

`rotscope` surfaces those exact failure modes locally so you know *when* to compact, *what* bloated your window, and *which* workflows should be offloaded to subagents.

## Commands & Flags

```bash
# Scan recent sessions across all 4 detected agents
npx rotscope@0.3.1

# Filter by agent and limit rows
npx rotscope@0.3.1 --agent claude --limit 10
npx rotscope@0.3.1 --agent codex --limit 10
npx rotscope@0.3.1 --agent gemini --limit 10
npx rotscope@0.3.1 --agent antigravity --limit 10

# Deep-dive into a specific session by ID prefix
npx rotscope@0.3.1 session <id-prefix>

# Override context window budget explicitly (supports 200k, 1m, or exact integer)
npx rotscope@0.3.1 --budget 1m --agent claude

# Print live single-line badge for Claude Code statusLine / tmux / prompts
npx rotscope@0.3.1 statusline
npx rotscope@0.3.1 statusline --no-color --ascii

# Start zero-dependency stdio MCP server for Claude Code, Cursor, Windsurf, Codex & Antigravity
npx rotscope@0.3.1 mcp

# Export structured JSON for dashboards, hooks, or scripts
npx rotscope@0.3.1 --json
npx rotscope@0.3.1 session <id-prefix> --json
npx rotscope@0.3.1 statusline --json

# Enforce token-hygiene thresholds in CI or benchmark harnesses (exits 1 if waste > max-waste)
npx rotscope@0.3.1 --ci --max-waste 35 --dir ./transcripts
```

| Flag | Default | Description |
| :--- | :--- | :--- |
| `-a, --agent <name>` | `all` | Filter by agent: `all`, `claude`, `codex`, `gemini`, or `antigravity` |
| `-n, --limit <n>` | `15` | Maximum sessions shown in overview |
| `-d, --dir <path>` | *(auto)* | Scan `.jsonl` and `session-*.json` transcripts in a custom directory |
| `-b, --budget <tokens>` | *(auto)* | Override context window budget (e.g. `200k`, `1m`, `200000`, or `$ROTSCOPE_WINDOW_BUDGET`) |
| `--json` | `false` | Output machine-readable JSON |
| `--ci` | `false` | Exit with code `1` when `wastePercent > maxWaste` |
| `--max-waste <%>` | `35` | Maximum allowed token waste percentage in `--ci` mode |
| `--no-color` | `false` | Disable ANSI colors (also respects `NO_COLOR`) |
| `--ascii` | `false` | Use pure ASCII bars/badges without Unicode or emoji (auto on `TERM=dumb`) |

## How Signal Ratio Works

For each session's active post-compaction context window (`currentContextTokens`), `rotscope` measures three noise buckets:

- **Duplicate Read Waste**: Redundant tokens from overlapping re-reads of the same normalized file path.
- **Oversized Tool Output Bloat**: Excess tokens from single command/search turns exceeding `2,000` tokens (or single non-duplicate file reads exceeding `6,000` tokens).
- **Stale Compaction Churn**: Aged tool-output decay across long uncompacted loops (`>18` steps) and window dilution past the `35%` smart zone.

$$\text{Signal Ratio \%} = 100 - \text{round}\!\left(\frac{\text{Total Waste Tokens}}{\text{Active Context Tokens}} \times 100\right)$$

Sessions are classified into four operational zones:

| Zone | Window Usage | Signal Ratio | Meaning |
| :--- | :--- | :--- | :--- |
| `SMART` | `< 35%` | `>= 65%` | Peak reasoning fidelity & low distractor noise |
| `CAUTION` | `35–55%` | `50–64%` | Rising noise; schedule a `/compact` at the next milestone |
| `ROT` | `55–70%` | `< 50%` | Active context rot; prune raw tool history now |
| `CRITICAL` | `>= 70%` | *Any* | Severe window saturation; run `HIGH /compact` or handoff |

See [docs/METRICS.md](./docs/METRICS.md) for full formulas and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for adapter internals.

## Supported Agents

`rotscope` reads local transcripts in strictly read-only mode—zero network requests, zero telemetry, zero external npm packages:

| Agent | Default Local Transcript Path | Window Budget |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`) | `200K` (`1M` for `1m` models) |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl` (or `$CODEX_HOME/sessions`) | `200K` (or rollout `model_context_window`) |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/session-*.json` | `1.00M` |
| **Google Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | `1.00M` (`200K` for Claude models) |

## Contributing

Contributions and new agent adapters (Cursor, Aider, Windsurf, Cline, Roo Code) are welcome! Please see [CONTRIBUTING.md](./CONTRIBUTING.md) and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 Ulas Dursun.

---

<sub>If `rotscope` saves you tokens and keeps your agents sharp, consider [sponsoring on GitHub](https://github.com/sponsors/Ulas-Dursun) or [buying a coffee](https://buymeacoffee.com/ulasdursun).</sub>
