# Architecture

`rotscope` is built as a modular, zero-dependency ESM Node.js CLI (`>= 20.0.0`) with a strict boundary between **agent transcript adapters**, **agent-agnostic core metrics**, and **output renderers**.

## Data Flow

```mermaid
flowchart LR
  subgraph Sources["Local Agent Transcripts (Read-Only)"]
    CC["~/.claude/projects/**/*.jsonl"]
    CX["~/.codex/sessions/**/*.jsonl"]
    GM["~/.gemini/tmp/*/chats/session-*.json"]
    AG["~/.gemini/antigravity/brain/**/transcript.jsonl"]
    CD["Custom --dir (.jsonl / .json)"]
  end

  subgraph Adapters["src/adapters/"]
    IDX["index.mjs (Auto-Classifier & Discovery)"]
    CCA["claude-code.mjs"]
    CXA["codex.mjs"]
    GMA["gemini-cli.mjs"]
    AGA["antigravity.mjs"]
  end

  subgraph Core["src/core/"]
    DUP["duplicates.mjs (Path & Range Overlap)"]
    MET["metrics.mjs (Signal Ratio & Zones)"]
    ADV["advisor.mjs (Agent-Tailored /compact)"]
    MOD["model.mjs (SessionSummary Schema)"]
  end

  subgraph Render["src/render/, src/mcp/ & bin/"]
    CLI["bin/rotscope.mjs"]
    TRM["terminal.mjs (Table, Forensics & Statusline)"]
    JSN["json.mjs (--json & --ci)"]
    MCP["mcp/server.mjs (Stdio JSON-RPC 2.0 MCP + Resources)"]
    UI["mcp/ui/dashboard.html (Zero-Dep MCP App UI)"]
  end

  CC --> IDX
  CX --> IDX
  GM --> IDX
  AG --> IDX
  CD --> IDX
  IDX --> CCA
  IDX --> CXA
  IDX --> GMA
  IDX --> AGA
  CCA --> MET
  CXA --> MET
  GMA --> MET
  AGA --> MET
  DUP --> MET
  MOD --> MET
  MET --> ADV
  ADV --> CLI
  CLI --> TRM
  CLI --> JSN
  CLI --> MCP
  MCP --> UI
```

## Module Breakdown

### `bin/rotscope.mjs`
- Parses CLI flags via `node:util` (`parseArgs`).
- Routes between fleet overview (`rotscope`), single-session forensics (`rotscope session <id-prefix>`), live statusline mode (`rotscope statusline`), and the stdio MCP server (`rotscope mcp`).
- Reads optional non-TTY stdin JSON (~40ms non-blocking check) in `statusline` mode so Claude Code `statusLine` hooks analyze `transcript_path` directly without directory scans.
- Evaluates `--ci` / `--max-waste` thresholds and sets deterministic exit codes (`0` pass, `1` fail).

### `src/mcp/server.mjs`, `src/mcp/ui/dashboard.html` & Plugin Manifests
- **`src/mcp/server.mjs`**: Pure-Node stdio JSON-RPC 2.0 MCP server (`2025-06-18` / `2025-03-26` / `2024-11-05`) with zero external dependencies. Transparently parses both newline-delimited JSON-RPC frames and LSP-style `Content-Length` framed payloads for universal compatibility across Claude Code, Cursor, Windsurf, Codex, and Antigravity. Exposes `open_rotscope_dashboard`, `check_context_health`, `list_recent_sessions`, and `get_compact_plan`, plus MCP Apps resources (`resources/list`, `resources/read`) serving `ui://rotscope/dashboard.html` (`text/html;profile=mcp-app`).
- **`src/mcp/ui/dashboard.html`**: Single-file, zero-dependency interactive MCP App dashboard communicating over the SEP-1865 `postMessage` JSON-RPC 2.0 bridge (`ui/initialize`, `ui/notifications/initialized`, `ui/notifications/tool-result`, `tools/call`). Renders host-theme-aware dark/light styling, fleet Signal Ratio KPIs, agent filter pills, clickable session cards, forensic waste breakdowns, duplicate read tables, bloating steps, subagent rollups, and a live `auto`/`low`/`medium`/`high` `/compact` command builder with 1-click copy.
- **`plugin.json` & `mcp_config.json` / `.claude-plugin/plugin.json` & `.mcp.json` / `skills/rotscope/SKILL.md`**: Drop-in plugin manifests and Agent Skill instructions teaching coding agents when to open the dashboard, inspect context health, and trigger lossless `/compact` checkpoints.

### `src/core/`
- **`model.mjs`**: Canonical `SessionSummary` and `SessionEvent` factories, model/agent context window budgets (`200K`, `1M`, or rollout-reported `model_context_window`), and token formatting utilities.
- **`duplicates.mjs`**: Cross-platform file path normalization (normalizing Windows drive letters, backslashes, quotes, and `./` segments) and range-aware duplicate read detection. Strictly disjoint paginated line reads (`1–400`, then `401–800`) are distinguished from overlapping redundant reads.
- **`metrics.mjs`**: Computes active context category apportionment, duplicate read waste, oversized tool bloat, stale compaction churn, `signalRatioPercent`, `wastePercent`, `zone`, KV-cache hit rates, subagent token rollups, and fleet summaries.
- **`advisor.mjs`**: Generates `low` / `medium` / `high` `/compact` prompts and actionable hygiene tips tailored to each supported agent (`claude-code`, `codex`, `gemini-cli`, and `antigravity`).

### `src/adapters/`
- **`claude-code.mjs`**: Walks `~/.claude/projects/**/*.jsonl`, deduplicating streaming assistant chunks by `message.id`, attributing context deltas across `tool_use` calls weighted by `tool_result` payload sizes, handling compaction boundaries, and rolling up `isSidechain` / `subagents/` runs under their parent session.
- **`codex.mjs`**: Walks `~/.codex/sessions/**/*.jsonl` (or `$CODEX_HOME/sessions`), parsing OpenAI Codex CLI rollout events (`session_meta`, `turn_context`, `response_item` `function_call` / `custom_tool_call` / `shell` / `read_file` / `apply_patch`, and `event_msg` `token_count` with inclusive `cached_input_tokens` normalization).
- **`gemini-cli.mjs`**: Walks `~/.gemini/tmp/*/chats/session-*.json`, parsing Gemini CLI chat session JSON documents (`messages`, `thoughts`, `toolCalls` `read_file` / `run_shell_command`, and `tokens` `{ input, output, cached, total }`).
- **`antigravity.mjs`**: Scans `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`, tracking `PLANNER_RESPONSE` token usage, `CHECKPOINT` compactions, JSON-quoted tool arguments, and spawned subagent trees.
- **`index.mjs`**: Unifies session discovery across all 4 default agent roots or custom `--dir` directories via lightweight header classification (`classifyTranscriptFile`) and direct single-file parsing (`parseSingleTranscriptFile`).

### `src/render/`
- **`terminal.mjs`**: Zero-dependency ANSI formatter for fleet overview tables, deep-dive forensic reports, and single-line `statusline` badges (`NO_COLOR`, `TERM=dumb`, and `--no-color` aware).
- **`json.mjs`**: Deterministic JSON serializer for CI pipelines, statusline hooks, and dashboards.
