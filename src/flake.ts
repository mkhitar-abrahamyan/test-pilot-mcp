import { runTests } from './runner-exec.js';
import type { CommandRunner, FlakeResult, RunnerKind } from './types.js';

export async function detectFlakes(
  runnerExec: CommandRunner,
  opts: {
    cwd: string;
    runner?: RunnerKind;
    files?: string[];
    grep?: string;
    runs?: number;
    timeoutMs?: number;
  },
): Promise<FlakeResult> {
  const runs = Math.min(Math.max(opts.runs ?? 5, 2), 20);
  let passedRuns = 0;
  let failedRuns = 0;
  let totalDuration = 0;
  let resolvedRunner: RunnerKind = opts.runner ?? 'node-test';
  const signatures = new Map<string, number>();

  for (let i = 0; i < runs; i++) {
    const res = await runTests(runnerExec, {
      cwd: opts.cwd,
      runner: opts.runner,
      files: opts.files,
      grep: opts.grep,
      timeoutMs: opts.timeoutMs,
    });
    resolvedRunner = res.runner;
    totalDuration += res.durationMs;

    if (res.exitCode === 0 && res.failed === 0) {
      passedRuns++;
    } else {
      failedRuns++;
      if (res.failures.length) {
        for (const f of res.failures) {
          const sig = `${f.test}: ${f.message}`.slice(0, 240);
          signatures.set(sig, (signatures.get(sig) ?? 0) + 1);
        }
      } else {
        const sig = `exit ${res.exitCode}`;
        signatures.set(sig, (signatures.get(sig) ?? 0) + 1);
      }
    }
  }

  return {
    cwd: opts.cwd,
    runner: resolvedRunner,
    runs,
    passedRuns,
    failedRuns,
    passRate: Math.round((passedRuns / runs) * 1000) / 10,
    flaky: passedRuns > 0 && failedRuns > 0,
    avgDurationMs: Math.round(totalDuration / runs),
    failureSignatures: [...signatures.entries()]
      .map(([signature, count]) => ({ signature, count }))
      .sort((a, b) => b.count - a.count),
  };
}
