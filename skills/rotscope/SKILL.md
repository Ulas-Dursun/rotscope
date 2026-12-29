---
name: rotscope
description: Audit AI coding agent context window health, Signal Ratio %, duplicate file reads, tool output bloat, and lossless /compact compaction plans via the rotscope MCP server or CLI. Use when the user asks about context rot, token usage, KV-cache efficiency, or /compact prompts, or proactively after heavy debugging/test loops before starting a major feature.
---

# Rotscope — Context Hygiene & Compaction Skill

Context windows degrade in multi-hop recall and instruction adherence long before hitting `100%` of the nominal token limit. Use `rotscope` to measure **Signal Ratio %** vs. distractor waste and keep coding sessions inside the **SMART** zone.

## When to Run a Context Health Check

Call `check_context_health` (or `npx rotscope@0.3.1 statusline --json` if MCP tools are unavailable):

1. **User request**: Whenever the user asks *"How is my context window doing?"*, *"Check my context rot"*, *"Should we compact?"*, or *"Why are responses slowing down?"*
2. **Post-debugging checkpoint**: After running verbose test suites, build logs, stack-trace hunts, or reading 5+ files across iterative fixes.
3. **Pre-feature boundary**: Before transitioning from investigation or bug-fixing into implementing a new multi-file feature.

## Interpreting Operational Zones

| Zone | Window Saturation | Signal Ratio | Required Action |
| :--- | :--- | :--- | :--- |
| **SMART** | `< 35%` | `>= 65%` | Continue working normally. Preserve clean hygiene. |
| **CAUTION** | `35–55%` | `50–64%` | Finish the current atomic edit, then propose a `MEDIUM` `/compact` before starting the next task. |
| **ROT** | `55–70%` | `< 50%` | Active context rot. Call `get_compact_plan` (`mode: "auto"`) and give the user the ready-to-paste `/compact` prompt now. |
| **CRITICAL** | `>= 70%` | *Any* | Severe saturation. Call `get_compact_plan` (`mode: "high"`) immediately or prepare a clean session handoff. |

## MCP Tool Workflow

### 1. Open Interactive Dashboard (`open_rotscope_dashboard`)
- Call `open_rotscope_dashboard` (`{}` or `{ "agent": "all" | "claude" | "codex" | "gemini" | "antigravity", "sessionId": "<prefix>" }`) when the user asks to open or visualize the Context Rot dashboard in the side pane (Antigravity / MCP-App-compatible IDEs).
- The dashboard hydrates immediately with fleet Signal Ratio %, session cards, duplicate file reads, top bloating steps, subagent token rollups, and a live `auto`/`low`/`medium`/`high` `/compact` command builder.

### 2. Audit Active Session (`check_context_health`)
- Call `check_context_health` with `{}` to inspect the latest active transcript (or pass `{ "sessionId": "<prefix>", "agent": "claude" | "codex" | "gemini" | "antigravity" }`).
- Report the **Zone**, **Signal Ratio %**, **Context Load**, **KV-Cache Hit %**, and any **Duplicate File Reads** or **Top Bloating Steps** concisely in 3–5 lines.

### 3. Generate Lossless Compaction Plan (`get_compact_plan`)
- When a session enters `CAUTION`, `ROT`, or `CRITICAL`—or when the user asks for a `/compact` or handoff prompt—call `get_compact_plan` with `{ "mode": "auto" }` (or `"low"`, `"medium"`, `"high"`).
- Present the returned `/compact ...` command in a copyable block so the user can run it without losing touched file paths, architectural invariants, or remaining checklist items.

### 4. Compare Recent Sessions (`list_recent_sessions`)
- Call `list_recent_sessions` (`{ "limit": 10 }`) when auditing token hygiene across multiple recent tasks or agents (`claude-code`, `codex`, `gemini-cli`, `antigravity`).

## In-Flight Habits to Prevent Context Rot

- **Avoid duplicate full-file reads**: If `check_context_health` flags repeated reads on the same file, switch to targeted line-range reads (`offset`/`limit` or `StartLine`/`EndLine`) instead of re-reading entire files after small edits.
- **Keep raw stdout out of main context**: Filter noisy test/build/log commands (`--quiet`, `--bail`, `| tail -n 80`) rather than dumping thousands of lines into prompt history.
- **Delegate broad exploration**: Offload repo-wide searches, log triage, and multi-module audits to subagents so only distilled findings enter the main conversation.
