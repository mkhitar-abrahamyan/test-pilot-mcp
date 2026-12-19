export type RunnerKind = 'vitest' | 'jest' | 'playwright' | 'node-test';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface CommandRunner {
  exec(
    executable: string,
    args: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ): Promise<CommandResult>;
}

export interface DetectedRunnerInfo {
  cwd: string;
  packageName: string | null;
  detected: RunnerKind[];
  recommended: RunnerKind | null;
  scripts: Record<string, string>;
  localBinaries: Partial<Record<RunnerKind, string>>;
}

export interface StructuredFailure {
  test: string;
  suite?: string;
  file: string | null;
  line: number | null;
  expected?: string;
  actual?: string;
  message: string;
  stackTop: string[];
}

export interface TestRunResult {
  cwd: string;
  runner: RunnerKind;
  command: string;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  exitCode: number;
  durationMs: number;
  truncatedFailures: boolean;
  failures: StructuredFailure[];
  stderrTail?: string;
  skippedReason?: string;
}

export interface LineRange {
  start: number;
  end: number;
}

export interface ChangedFileDiff {
  file: string;
  changedRanges: LineRange[];
}

export interface FileCoverageGap {
  file: string;
  changedLinesCount: number;
  coveredChangedLines: number;
  uncoveredRanges: LineRange[];
  diffCoveragePct: number;
}

export interface CoverageDiffResult {
  cwd: string;
  runner: RunnerKind;
  baseRef: string;
  filesAnalyzed: number;
  overallDiffCoveragePct: number | null;
  gaps: FileCoverageGap[];
  testsExitCode?: number;
  skippedReason?: string;
}

export interface FlakeResult {
  cwd: string;
  runner: RunnerKind;
  runs: number;
  passedRuns: number;
  failedRuns: number;
  passRate: number;
  flaky: boolean;
  avgDurationMs: number;
  failureSignatures: Array<{ signature: string; count: number }>;
}

export interface TestPilotServerOptions {
  workspaceRoot?: string;
  runner?: CommandRunner;
}
