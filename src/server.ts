import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { runCoverageDiff } from './coverage.js';
import { detectRunners } from './detect.js';
import { detectFlakes } from './flake.js';
import { getChangedFileDiffs, mapChangedFilesToTests } from './git-diff.js';
import { NodeCommandRunner, runTests } from './runner-exec.js';
import {
  resolveContainedPath,
  TestPilotError,
  validateExistingDir,
  validateGitRef,
  validateTestFiles,
} from './safety.js';
import type { RunnerKind, TestPilotServerOptions } from './types.js';

function jsonResult(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const payload =
    err instanceof TestPilotError
      ? { error: err.code, message: err.message }
      : { error: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

async function withHandling<T>(fn: () => Promise<T> | T) {
  try {
    return jsonResult(await fn());
  } catch (err) {
    return errorResult(err);
  }
}

const runnerEnum = z.enum(['vitest', 'jest', 'playwright', 'node-test']);

export function createTestPilotServer(options: TestPilotServerOptions = {}): McpServer {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const runnerExec = options.runner ?? new NodeCommandRunner();

  const server = new McpServer({
    name: 'test-pilot-mcp',
    version: '0.1.0',
  });

  const resolveContainedFile = (dir: string, filePath: string): string =>
    resolveContainedPath(workspaceRoot, path.resolve(dir, filePath));

  server.tool(
    'test_detect',
    'Detect configured test runners (vitest, jest, playwright, node-test), test scripts, and local binaries in a project directory',
    {
      cwd: z.string().optional().describe('Project directory inside workspaceRoot'),
    },
    async (args) =>
      withHandling(() => {
        const dir = validateExistingDir(workspaceRoot, args.cwd);
        return detectRunners(dir);
      }),
  );

  server.tool(
    'test_list_affected',
    'Preview which test files map to current git changes (dry run without executing tests)',
    {
      cwd: z.string().optional().describe('Project directory inside workspaceRoot'),
      runner: runnerEnum.optional().describe('Optional runner hint (affects src vs dist test matching)'),
      baseRef: z.string().optional().describe('Git base ref for diff (default: HEAD)'),
    },
    async (args) =>
      withHandling(() => {
        const dir = validateExistingDir(workspaceRoot, args.cwd);
        const baseRef = args.baseRef ? validateGitRef(args.baseRef) : 'HEAD';
        const detected = detectRunners(dir);
        const runner = (args.runner as RunnerKind | undefined) ?? detected.recommended ?? 'node-test';
        const diffs = getChangedFileDiffs(dir, baseRef);
        const changedFiles = diffs.map((d) => d.file);
        const matchedTests = mapChangedFilesToTests(dir, changedFiles, { runner });
        return {
          cwd: dir,
          runner,
          baseRef,
          changedFiles,
          matchedTests,
        };
      }),
  );

  server.tool(
    'test_run',
    'Run targeted or diff-scoped tests and return structured counts + compact failures (file, line, expected, actual, top stack frames)',
    {
      cwd: z.string().optional().describe('Project directory inside workspaceRoot'),
      runner: runnerEnum.optional().describe('Override detected runner: vitest | jest | playwright | node-test'),
      files: z.array(z.string().min(1)).optional().describe('Explicit test file paths relative to cwd'),
      grep: z.string().optional().describe('Optional test name filter'),
      changedOnly: z.boolean().optional().describe('Run only tests mapped from current git diff'),
      baseRef: z.string().optional().describe('Git base ref for changedOnly (default: HEAD)'),
      maxFailures: z.number().int().min(1).max(100).optional().describe('Max failures returned (default: 20)'),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe('Execution timeout in ms (default: 120000)'),
    },
    async (args) =>
      withHandling(async () => {
        const dir = validateExistingDir(workspaceRoot, args.cwd);
        const files = args.files ? validateTestFiles(workspaceRoot, dir, args.files) : undefined;
        const baseRef = args.baseRef ? validateGitRef(args.baseRef) : undefined;
        return runTests(runnerExec, {
          cwd: dir,
          runner: args.runner as RunnerKind | undefined,
          files,
          grep: args.grep,
          changedOnly: args.changedOnly,
          baseRef,
          maxFailures: args.maxFailures,
          timeoutMs: args.timeoutMs,
        });
      }),
  );

  server.tool(
    'test_coverage_diff',
    'Measure coverage for modified files and report ONLY uncovered line ranges inside current git diff hunks',
    {
      cwd: z.string().optional().describe('Project directory inside workspaceRoot'),
      runner: runnerEnum.optional().describe('Runner used to collect coverage: vitest | jest | node-test'),
      baseRef: z.string().optional().describe('Git base ref for diff hunks (default: HEAD)'),
      files: z.array(z.string().min(1)).optional().describe('Explicit test files to execute for coverage'),
      lcovPath: z.string().optional().describe('Optional existing lcov.info path (skips re-running tests)'),
      istanbulJsonPath: z.string().optional().describe('Optional existing coverage-final.json path (skips re-running tests)'),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe('Execution timeout in ms'),
    },
    async (args) =>
      withHandling(async () => {
        const dir = validateExistingDir(workspaceRoot, args.cwd);
        const files = args.files ? validateTestFiles(workspaceRoot, dir, args.files) : undefined;
        const baseRef = args.baseRef ? validateGitRef(args.baseRef) : undefined;
        const lcovPath = args.lcovPath ? resolveContainedFile(dir, args.lcovPath) : undefined;
        const istanbulJsonPath = args.istanbulJsonPath
          ? resolveContainedFile(dir, args.istanbulJsonPath)
          : undefined;
        return runCoverageDiff(runnerExec, {
          cwd: dir,
          runner: args.runner as RunnerKind | undefined,
          baseRef,
          files,
          lcovPath,
          istanbulJsonPath,
          timeoutMs: args.timeoutMs,
        });
      }),
  );

  server.tool(
    'test_flake',
    'Re-run a targeted test file or pattern multiple times to detect flakiness, pass rate, and distinct failure signatures',
    {
      cwd: z.string().optional().describe('Project directory inside workspaceRoot'),
      runner: runnerEnum.optional().describe('Override detected runner'),
      files: z.array(z.string().min(1)).optional().describe('Target test files'),
      grep: z.string().optional().describe('Target test name pattern'),
      runs: z.number().int().min(2).max(20).optional().describe('Number of iterations (default: 5, max: 20)'),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe('Per-run timeout in ms'),
    },
    async (args) =>
      withHandling(async () => {
        const dir = validateExistingDir(workspaceRoot, args.cwd);
        const files = args.files ? validateTestFiles(workspaceRoot, dir, args.files) : undefined;
        return detectFlakes(runnerExec, {
          cwd: dir,
          runner: args.runner as RunnerKind | undefined,
          files,
          grep: args.grep,
          runs: args.runs,
          timeoutMs: args.timeoutMs,
        });
      }),
  );

  return server;
}
