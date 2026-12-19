# test-pilot-mcp

Structured, diff-scoped test runner, coverage-diff analyzer, and flake detector MCP server supporting **Vitest**, **Jest**, **Playwright**, and **`node:test`**.

## Tools

- `test_detect` — Detect configured runners, test scripts, and local `node_modules` entrypoints.
- `test_list_affected` — Dry-run preview of changed git files and mapped test files (handles both `src/` TS runners and compiled-`dist/` `node --test` repos, plus import-scan fallback).
- `test_run` — Run targeted or `changedOnly` tests (uses native Vitest `--changed` and Jest `--changedSince` dependency-graph scoping, with file/import mapping for `node:test` and Playwright) and return structured counts + compact failure details (`file`, `line`, `expected`, `actual`, trimmed stack frames).
- `test_coverage_diff` — Intersect V8/Istanbul (`coverage-final.json`) or LCOV coverage with current git diff hunks to surface only uncovered lines you just changed.
- `test_flake` — Re-run a targeted test N times (`2..20`) to measure pass rate, flakiness, and clustered failure signatures.

## Quick Start (MCP Config)

```json
{
  "mcpServers": {
    "test-pilot": {
      "command": "npx",
      "args": ["-y", "test-pilot-mcp"],
      "env": {
        "TEST_PILOT_ROOT": "/path/to/workspace"
      }
    }
  }
}
```

## Diagnostics

```bash
npm run build
node dist/index.js --doctor
```
