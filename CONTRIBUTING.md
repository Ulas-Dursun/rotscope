# Contributing to rotscope

Thank you for helping improve `rotscope`! Our goal is to keep agent context diagnostics fast, transparent, privacy-preserving, and completely dependency-free.

## Design Principles

1. **Zero Runtime or Dev Dependencies**: `rotscope` uses only built-in Node.js modules (`node:fs`, `node:path`, `node:os`, `node:util`, `node:test`, `node:assert/strict`) and works out-of-the-box on Node.js >= 20.0.0 across Linux, macOS, and Windows. Do not import experimental runtime APIs such as `node:sqlite`.
2. **100% Local & Read-Only**: Adapters must never mutate user transcripts, make network calls, or write telemetry.
3. **Synthetic Fixtures Only**: Never include real user prompts, personal file paths, session IDs, or proprietary snippets in test fixtures or examples.

## Local Development

```bash
git clone https://github.com/Ulas-Dursun/rotscope.git
cd rotscope
npm test
node ./bin/rotscope.mjs --dir ./test/fixtures
```

## Adding a New Agent Adapter

1. Create `src/adapters/<agent-name>.mjs` exporting:
   - `discover<Agent>Sessions(options)` — scans default local transcript locations or a custom `--dir`.
   - `parse<Agent>Session(filePath, options)` — normalizes transcript events into `buildSessionSummary(...)` from `src/core/metrics.mjs`.
2. Register the adapter in `src/adapters/index.mjs`.
3. Add a synthetic `.jsonl` fixture under `test/fixtures/` and unit tests in `test/rotscope.test.mjs`.
4. Update `README.md` and `docs/ARCHITECTURE.md`.

## Pull Request Checklist

- [ ] `node --check` passes on all `.mjs` files
- [ ] `npm test` passes on Node 20+
- [ ] Zero external dependencies added to `package.json`
- [ ] Documentation updated if metrics or CLI flags changed

## Release versions

Set the new version in `package.json` with `npm version patch --no-git-tag-version`
(or choose a minor or major bump). Run `npm run sync-version`, then `npm test`.
Review and commit the manifests, MCP pins, examples and runtime versions together
before tagging. CI checks for drift without editing files.
