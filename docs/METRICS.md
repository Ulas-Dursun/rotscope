# Metrics Reference

This document defines the exact formulas used by `rotscope` to evaluate agent context health.

## 1. Active Context Window (`currentContextTokens`)

For every assistant turn in the current active segment (since session start or the latest `/compact` checkpoint):

- **Claude Code**:
  $$\text{Turn Context} = \text{input\_tokens} + \text{cache\_creation\_input\_tokens} + \text{cache\_read\_input\_tokens}$$
- **Google Antigravity**:
  $$\text{Turn Context} = \text{input\_tokens} + \text{cache\_read\_tokens}$$

`currentContextTokens` is the latest active turn's prompt context size, and `windowUsagePercent` is:

$$\text{windowUsagePercent} = \text{round}_1\!\left(\frac{\text{currentContextTokens}}{\text{windowBudgetTokens}} \times 100\right)$$

## 2. Token Waste Components

All waste components are scoped to the **active post-compaction segment** and bounded so their sum never exceeds `currentContextTokens`.

### A. Duplicate File Read Waste (`duplicateReadTokens`)
File paths in read tools (`Read`, `View`, `read_file`) are normalized across POSIX and Windows. A read of file $p$ over line interval $[s_i, e_i]$ is marked **redundant** if any earlier read of $p$ in the active segment covered an overlapping interval ($s_j \le e_i \land s_i \le e_j$). Full-file reads cover $[1, \infty)$.

$$\text{wastedTokens}(p) = \max\!\left(r_p \times 400,\; \text{round}\!\left(\sum_{i \in \text{redundant}(p)} \hat{t}_i\right)\right)$$

where $r_p$ is the number of redundant reads of $p$ and $\hat{t}_i$ is the attributed context delta (or tool result token estimate) for read $i$.

### B. Oversized Tool Output Bloat (`oversizedToolTokens`)
Single-step tool deltas that inject large raw payloads into active context contribute excess tokens above practical reading thresholds:

- **Command / Search / MCP tools** (`command_output`): $\max(0, \Delta_{\text{step}} - 2{,}000)$
- **Single non-duplicate file reads** (`file_read`): $\max(0, \Delta_{\text{step}} - 6{,}000)$

### C. Stale Pre-Compaction Churn (`staleCompactionTokens`)
Captures uncompacted tool-history decay and window-saturation dilution:

1. **Uncompacted step decay** (when `stepsSinceCompaction > 18`):
   $$\text{round}\!\left(T_{\text{unpenalizedTool}} \times \min(0.40,\; (\text{stepsSinceCompaction} - 18) \times 0.015)\right)$$
2. **Post-Smart-Zone dilution** (when `windowUsagePercent > 35%`):
   $$\text{round}\!\left(0.12 \times \max(0,\; \text{currentContextTokens} - 0.35 \times \text{windowBudgetTokens})\right)$$

## 3. Signal Ratio % & Waste %

$$\text{totalWasteTokens} = \min\!\left(\text{currentContextTokens},\; \text{duplicateReadTokens} + \text{oversizedToolTokens} + \text{staleCompactionTokens}\right)$$

$$\text{wastePercent} = \text{clamp}_{[0, 100]}\!\left(\text{round}\!\left(\frac{\text{totalWasteTokens}}{\text{currentContextTokens}} \times 100\right)\right)$$

$$\text{signalRatioPercent} = 100 - \text{wastePercent}$$

When `currentContextTokens == 0`, `signalRatioPercent = 100` and `wastePercent = 0`.

## 4. Zone Classification

Zones are evaluated in strict priority order:

1. **`CRITICAL`**: `windowUsagePercent >= 70`
2. **`ROT`**: `55 <= windowUsagePercent < 70` **OR** `signalRatioPercent < 50`
3. **`CAUTION`**: `35 <= windowUsagePercent < 55` **OR** `50 <= signalRatioPercent < 65`
4. **`SMART`**: `windowUsagePercent < 35` **AND** `signalRatioPercent >= 65`

## 5. KV-Cache Hit % & Tool Output Bloat %

- **Latest KV-Cache Hit % (`kvCacheHitPercent`)**:
  $$\text{round}\!\left(\frac{\text{lastCacheReadTokens}}{\text{currentContextTokens}} \times 100\right)$$
- **Cumulative Session Cache Read % (`sessionCacheReadPercent`)**:
  $$\text{round}\!\left(\frac{\sum \text{cacheReadTokens}}{\sum (\text{cacheReadTokens} + \text{inputTokens} + \text{cacheCreationTokens})} \times 100\right)$$
- **Tool Output Bloat % (`toolOutputBloatPercent`)**:
  Share of non-base active context (`currentContextTokens - basePrefixTokens`) attributed to file reads and command/search outputs:
  $$\text{round}\!\left(\frac{\text{fileReadTokens} + \text{commandOutputTokens}}{\max(1,\; \text{currentContextTokens} - \text{basePrefixTokens})} \times 100\right)$$
