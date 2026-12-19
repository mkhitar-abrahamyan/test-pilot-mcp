import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { detectRunners, findLocalRunnerEntry } from './detect.js';
import { getChangedFileDiffs, mapChangedFilesToTests } from './git-diff.js';
import { stripAnsi, TestPilotError } from './safety.js';
import type {
  CommandResult,
  CommandRunner,
  RunnerKind,
  StructuredFailure,
  TestRunResult,
} from './types.js';

const execFileAsync = promisify(execFile);

export class NodeCommandRunner implements CommandRunner {
  async exec(
    executable: string,
    args: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ): Promise<CommandResult> {
    const start = Date.now();
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
    delete childEnv.NODE_TEST_CONTEXT;
    try {
      const { stdout, stderr } = await execFileAsync(executable, args, {
        cwd: options.cwd,
        env: childEnv,
        shell: false,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      return {
        exitCode: 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        durationMs: Date.now() - start,
      };
    } catch (err: unknown) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return {
        exitCode: typeof e.code === 'number' ? e.code : 1,
        stdout: String(e.stdout ?? ''),
        stderr: String(e.stderr ?? e.message ?? ''),
        durationMs: Date.now() - start,
      };
    }
  }
}

function trimStack(raw: string | undefined, maxFrames = 5): string[] {
  if (!raw) return [];
  const clean = stripAnsi(raw);
  const frames = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.startsWith('at ') ||
        /^\s*\d+\s*\|/.test(l) ||
        /\((?:file:\/\/|\/|[A-Za-z]:\\)/.test(l),
    )
    .filter(
      (l) =>
        !l.includes('node:internal/') &&
        !l.includes('node:async_hooks') &&
        !l.includes('node_modules/vitest') &&
        !l.includes('node_modules/jest'),
    );
  return frames.slice(0, maxFrames);
}

function extractLocation(raw: string | undefined): { file: string | null; line: number | null } {
  if (!raw) return { file: null, line: null };
  const clean = stripAnsi(raw);
  const m = /\(?([A-Za-z]:\\[^():\n]+|\/[^():\n]+|[\w./-]+\.[cm]?[jt]sx?):(\d+)(?::\d+)?\)?/.exec(clean);
  if (!m) return { file: null, line: null };
  return { file: m[1].replace(/\\\\/g, '/').replace(/\\/g, '/'), line: Number(m[2]) };
}

function extractExpectedActual(raw: string): { expected?: string; actual?: string } {
  const clean = stripAnsi(raw);
  const exp = /^\s*(?:Expected|expected)\s*:\s*(.+)$/m.exec(clean)?.[1]?.trim();
  const act = /^\s*(?:Received|Actual|actual)\s*:\s*(.+)$/m.exec(clean)?.[1]?.trim();
  return {
    ...(exp ? { expected: exp.slice(0, 300) } : {}),
    ...(act ? { actual: act.slice(0, 300) } : {}),
  };
}

/**
 * Parses Vitest or Jest `--json` / `--reporter=json` output.
 */
export function parseVitestOrJestJson(rawJson: string): {
  passed: number;
  failed: number;
  skipped: number;
  failures: StructuredFailure[];
} {
  const data = JSON.parse(rawJson) as {
    numPassedTests?: number;
    numFailedTests?: number;
    numPendingTests?: number;
    numTodoTests?: number;
    testResults?: Array<{
      name?: string;
      message?: string;
      status?: string;
      assertionResults?: Array<{
        fullName?: string;
        title?: string;
        status?: string;
        ancestorTitles?: string[];
        location?: { line?: number } | null;
        failureMessages?: string[];
      }>;
    }>;
  };

  const failures: StructuredFailure[] = [];
  for (const suite of data.testResults ?? []) {
    const suiteFile = suite.name ? suite.name.replace(/\\/g, '/') : null;
    const assertions = suite.assertionResults ?? [];
    if (!assertions.length && suite.status === 'failed' && suite.message) {
      const loc = extractLocation(suite.message);
      failures.push({
        test: suiteFile ?? 'suite error',
        file: suiteFile ?? loc.file,
        line: loc.line,
        message: stripAnsi(suite.message).split(/\r?\n/)[0]?.slice(0, 400) ?? 'Suite failed',
        stackTop: trimStack(suite.message),
      });
      continue;
    }
    for (const a of assertions) {
      if (a.status !== 'failed') continue;
      const joined = (a.failureMessages ?? []).join('\n');
      const loc = extractLocation(joined);
      const ea = extractExpectedActual(joined);
      failures.push({
        test: a.fullName || a.title || 'unnamed test',
        suite: a.ancestorTitles?.join(' > ') || undefined,
        file: suiteFile ?? loc.file,
        line: a.location?.line ?? loc.line,
        ...ea,
        message: stripAnsi(joined).split(/\r?\n/).find((l) => l.trim().length > 0)?.slice(0, 400) ?? 'Assertion failed',
        stackTop: trimStack(joined),
      });
    }
  }

  return {
    passed: data.numPassedTests ?? 0,
    failed: data.numFailedTests ?? failures.length,
    skipped: (data.numPendingTests ?? 0) + (data.numTodoTests ?? 0),
    failures,
  };
}

/**
 * Parses Playwright `--reporter=json` output.
 */
export function parsePlaywrightJson(rawJson: string): {
  passed: number;
  failed: number;
  skipped: number;
  failures: StructuredFailure[];
} {
  interface PwSuite {
    title?: string;
    file?: string;
    suites?: PwSuite[];
    specs?: Array<{
      title?: string;
      file?: string;
      line?: number;
      tests?: Array<{
        status?: string;
        results?: Array<{
          status?: string;
          error?: { message?: string; stack?: string; location?: { file?: string; line?: number } };
        }>;
      }>;
    }>;
  }

  const root = JSON.parse(rawJson) as { suites?: PwSuite[] };
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures: StructuredFailure[] = [];

  const visit = (suite: PwSuite, trail: string[]) => {
    const nextTrail = suite.title ? [...trail, suite.title] : trail;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const last = test.results?.[test.results.length - 1];
        const st = last?.status ?? test.status ?? 'skipped';
        if (st === 'passed' || st === 'expected') passed++;
        else if (st === 'skipped') skipped++;
        else {
          failed++;
          const err = last?.error;
          const rawMsg = err?.message ?? 'Playwright test failed';
          const rawStack = err?.stack ?? rawMsg;
          const ea = extractExpectedActual(rawMsg);
          failures.push({
            test: [...nextTrail, spec.title ?? 'spec'].join(' > '),
            file: (err?.location?.file ?? spec.file ?? suite.file ?? null)?.replace(/\\/g, '/') ?? null,
            line: err?.location?.line ?? spec.line ?? null,
            ...ea,
            message: stripAnsi(rawMsg).split(/\r?\n/).find((l) => l.trim().length > 0)?.slice(0, 400) ?? 'Failed',
            stackTop: trimStack(rawStack),
          });
        }
      }
    }
    for (const child of suite.suites ?? []) visit(child, nextTrail);
  };

  for (const s of root.suites ?? []) visit(s, []);
  return { passed, failed, skipped, failures };
}

/**
 * Parses `node --test --test-reporter=tap` output into structured test counts and failures.
 */
export function parseNodeTap(rawTap: string): {
  passed: number;
  failed: number;
  skipped: number;
  failures: StructuredFailure[];
} {
  const lines = stripAnsi(rawTap).split(/\r?\n/);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures: StructuredFailure[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Leaf test lines (skip suite summaries that are preceded by indented subtests)
    const okMatch = /^(\s*)(ok|not ok)\s+\d+\s+-\s+(.*)$/.exec(line);
    if (!okMatch) continue;
    const indent = okMatch[1].length;
    const status = okMatch[2];
    const rest = okMatch[3];

    // Check if the next non-empty line is a YAML diagnostic block
    let yamlLines: string[] = [];
    if (lines[i + 1]?.trim() === '---') {
      let j = i + 2;
      while (j < lines.length && lines[j].trim() !== '...') {
        yamlLines.push(lines[j]);
        j++;
      }
      i = j;
    }

    const yamlText = yamlLines.join('\n');
    const isSuiteBlock = /\btype:\s*['"]?suite['"]?/.test(yamlText);
    if (isSuiteBlock) continue;

    if (/#\s*(?:SKIP|TODO)\b/i.test(rest)) {
      skipped++;
    } else if (status === 'ok') {
      passed++;
    } else {
      failed++;
      let errMsg = 'Assertion failed';
      const errIdx = yamlLines.findIndex((l) => /^\s*error:\s*/.test(l));
      if (errIdx >= 0) {
        const inline = yamlLines[errIdx].replace(/^\s*error:\s*/, '').trim();
        if (inline === '|-' || inline === '|' || inline === '>-' || inline === '>') {
          const baseIndent = yamlLines[errIdx].match(/^(\s*)/)?.[1].length ?? 0;
          const block: string[] = [];
          for (let k = errIdx + 1; k < yamlLines.length; k++) {
            const lineIndent = yamlLines[k].match(/^(\s*)/)?.[1].length ?? 0;
            if (yamlLines[k].trim() && lineIndent <= baseIndent) break;
            if (yamlLines[k].trim()) block.push(yamlLines[k].trim());
          }
          if (block.length) errMsg = block.join(' | ');
        } else if (inline) {
          errMsg = inline.replace(/^['"]|['"]$/g, '');
        }
      }
      const expected = /^\s*expected:\s*(.+)$/m.exec(yamlText)?.[1]?.trim();
      const actual = /^\s*actual:\s*(.+)$/m.exec(yamlText)?.[1]?.trim();
      const locationRaw = /^\s*location:\s*['"]?(.+?)['"]?$/m.exec(yamlText)?.[1];
      const stackIdx = yamlLines.findIndex((l) => /^\s*stack:\s*/.test(l));
      const stackBlock = stackIdx >= 0 ? yamlLines.slice(stackIdx + 1).join('\n') : yamlText;
      const loc = extractLocation(locationRaw ?? stackBlock);

      failures.push({
        test: rest.trim(),
        file: loc.file,
        line: loc.line,
        ...(expected ? { expected: expected.slice(0, 300) } : {}),
        ...(actual ? { actual: actual.slice(0, 300) } : {}),
        message: errMsg.slice(0, 400),
        stackTop: trimStack(stackBlock),
      });
    }
    void indent;
  }

  // Fallback to TAP summary comments if leaf counts were 0 (e.g., top-level diagnostics)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const p = /^#\s*pass\s+(\d+)/m.exec(rawTap);
    const f = /^#\s*fail\s+(\d+)/m.exec(rawTap);
    const s = /^#\s*skipped\s+(\d+)/m.exec(rawTap);
    if (p) passed = Number(p[1]);
    if (f) failed = Number(f[1]);
    if (s) skipped = Number(s[1]);
  }

  return { passed, failed, skipped, failures };
}

export async function runTests(
  runnerExec: CommandRunner,
  opts: {
    cwd: string;
    runner?: RunnerKind;
    files?: string[];
    grep?: string;
    changedOnly?: boolean;
    baseRef?: string;
    maxFailures?: number;
    timeoutMs?: number;
  },
): Promise<TestRunResult> {
  const detected = detectRunners(opts.cwd);
  const kind = opts.runner ?? detected.recommended ?? 'node-test';
  const maxFailures = Math.min(Math.max(opts.maxFailures ?? 20, 1), 100);
  const baseRef = opts.baseRef ?? 'HEAD';

  let targetFiles = opts.files ? [...opts.files] : [];
  let useNativeChangedFlag = false;

  if (opts.changedOnly && !targetFiles.length) {
    if (kind === 'vitest' || kind === 'jest') {
      // Native graph-based diff scoping in Vitest (--changed) and Jest (--changedSince)
      const diffs = getChangedFileDiffs(opts.cwd, baseRef);
      if (!diffs.length) {
        return {
          cwd: opts.cwd,
          runner: kind,
          command: '(skipped)',
          passed: 0,
          failed: 0,
          skipped: 0,
          total: 0,
          exitCode: 0,
          durationMs: 0,
          truncatedFailures: false,
          failures: [],
          skippedReason: 'No changed files detected in git diff.',
        };
      }
      useNativeChangedFlag = true;
    } else {
      const diffs = getChangedFileDiffs(opts.cwd, baseRef);
      if (!diffs.length) {
        return {
          cwd: opts.cwd,
          runner: kind,
          command: '(skipped)',
          passed: 0,
          failed: 0,
          skipped: 0,
          total: 0,
          exitCode: 0,
          durationMs: 0,
          truncatedFailures: false,
          failures: [],
          skippedReason: 'No changed files detected in git diff.',
        };
      }
      targetFiles = mapChangedFilesToTests(
        opts.cwd,
        diffs.map((d) => d.file),
        { runner: kind },
      );
      if (!targetFiles.length) {
        return {
          cwd: opts.cwd,
          runner: kind,
          command: '(skipped)',
          passed: 0,
          failed: 0,
          skipped: 0,
          total: 0,
          exitCode: 0,
          durationMs: 0,
          truncatedFailures: false,
          failures: [],
          skippedReason: `No matching test files found for ${diffs.length} changed file(s).`,
        };
      }
    }
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'test-pilot-report-'));
  const reportFile = path.join(tmpDir, 'report.json');

  try {
    const entry = findLocalRunnerEntry(opts.cwd, kind);
    let executable: string;
    let args: string[];
    let env: NodeJS.ProcessEnv | undefined;

    if (kind === 'node-test') {
      executable = process.execPath;
      args = ['--test', '--test-reporter=tap'];
      if (opts.grep) args.push('--test-name-pattern', opts.grep);
      args.push(...targetFiles);
    } else if (kind === 'vitest') {
      if (!entry) throw new TestPilotError('RUNNER_NOT_INSTALLED', 'vitest is not installed in node_modules.');
      executable = process.execPath;
      args = [entry, 'run', '--reporter=json', `--outputFile=${reportFile}`];
      if (useNativeChangedFlag) args.push('--changed', baseRef);
      if (opts.grep) args.push('-t', opts.grep);
      args.push(...targetFiles);
    } else if (kind === 'jest') {
      if (!entry) throw new TestPilotError('RUNNER_NOT_INSTALLED', 'jest is not installed in node_modules.');
      executable = process.execPath;
      args = [entry, '--json', `--outputFile=${reportFile}`, '--watchAll=false'];
      if (useNativeChangedFlag) args.push(`--changedSince=${baseRef}`);
      if (opts.grep) args.push('-t', opts.grep);
      args.push(...targetFiles);
    } else {
      if (!entry) throw new TestPilotError('RUNNER_NOT_INSTALLED', '@playwright/test is not installed in node_modules.');
      executable = process.execPath;
      args = [entry, 'test', '--reporter=json'];
      if (opts.grep) args.push('-g', opts.grep);
      args.push(...targetFiles);
      env = { PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile };
    }

    const res = await runnerExec.exec(executable, args, {
      cwd: opts.cwd,
      env,
      timeoutMs: opts.timeoutMs ?? 120_000,
    });

    let parsed: { passed: number; failed: number; skipped: number; failures: StructuredFailure[] } | null =
      null;

    if (kind === 'node-test') {
      parsed = parseNodeTap(res.stdout);
    } else if (existsSync(reportFile)) {
      const raw = readFileSync(reportFile, 'utf8');
      parsed = kind === 'playwright' ? parsePlaywrightJson(raw) : parseVitestOrJestJson(raw);
    } else {
      // Fallback: try parsing stdout if runner wrote JSON directly
      const firstBrace = res.stdout.indexOf('{');
      if (firstBrace >= 0) {
        try {
          const slice = res.stdout.slice(firstBrace);
          parsed = kind === 'playwright' ? parsePlaywrightJson(slice) : parseVitestOrJestJson(slice);
        } catch {
          parsed = null;
        }
      }
    }

    const commandDisplay = [path.basename(executable), ...args].join(' ');
    if (!parsed) {
      const stderrTail = stripAnsi(res.stderr || res.stdout).slice(-2000);
      return {
        cwd: opts.cwd,
        runner: kind,
        command: commandDisplay,
        passed: 0,
        failed: res.exitCode === 0 ? 0 : 1,
        skipped: 0,
        total: res.exitCode === 0 ? 0 : 1,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        truncatedFailures: false,
        failures:
          res.exitCode === 0
            ? []
            : [
                {
                  test: 'runner execution error',
                  file: null,
                  line: null,
                  message: stderrTail.split(/\r?\n/).find((l) => l.trim())?.slice(0, 400) ?? 'Runner failed without structured output',
                  stackTop: trimStack(stderrTail),
                },
              ],
        stderrTail,
      };
    }

    const truncatedFailures = parsed.failures.length > maxFailures;
    const failures = truncatedFailures ? parsed.failures.slice(0, maxFailures) : parsed.failures;
    const total = parsed.passed + parsed.failed + parsed.skipped;

    return {
      cwd: opts.cwd,
      runner: kind,
      command: commandDisplay,
      passed: parsed.passed,
      failed: parsed.failed,
      skipped: parsed.skipped,
      total,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      truncatedFailures,
      failures,
      ...(res.exitCode !== 0 && res.stderr.trim()
        ? { stderrTail: stripAnsi(res.stderr).slice(-1200) }
        : {}),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
