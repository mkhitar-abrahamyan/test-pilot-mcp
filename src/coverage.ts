import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectRunners, findLocalRunnerEntry } from './detect.js';
import { getChangedFileDiffs, mapChangedFilesToTests } from './git-diff.js';
import { TestPilotError } from './safety.js';
import type {
  ChangedFileDiff,
  CommandRunner,
  CoverageDiffResult,
  FileCoverageGap,
  LineRange,
  RunnerKind,
} from './types.js';

export type LineHitMap = Map<number, number>; // line -> execution count

export function parseLcov(lcovText: string, cwd: string): Map<string, LineHitMap> {
  const byFile = new Map<string, LineHitMap>();
  let current: string | null = null;
  for (const raw of lcovText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      let filePath = line.slice(3).trim();
      if (filePath.startsWith('file://')) {
        try {
          filePath = fileURLToPath(filePath);
        } catch {
          // keep raw if malformed URL
        }
      }
      const rel = path.isAbsolute(filePath)
        ? path.relative(cwd, filePath).split(path.sep).join('/')
        : filePath.replace(/\\/g, '/');
      current = rel;
      if (!byFile.has(current)) byFile.set(current, new Map());
    } else if (current && line.startsWith('DA:')) {
      const [ln, hits] = line.slice(3).split(',');
      const lineNum = Number(ln);
      const count = Number(hits);
      if (Number.isFinite(lineNum) && Number.isFinite(count)) {
        const map = byFile.get(current)!;
        map.set(lineNum, (map.get(lineNum) ?? 0) + count);
      }
    } else if (line === 'end_of_record') {
      current = null;
    }
  }
  return byFile;
}

export function parseIstanbulJson(jsonText: string, cwd: string): Map<string, LineHitMap> {
  const data = JSON.parse(jsonText) as Record<
    string,
    {
      path?: string;
      statementMap?: Record<string, { start?: { line?: number }; end?: { line?: number } }>;
      s?: Record<string, number>;
    }
  >;
  const byFile = new Map<string, LineHitMap>();

  for (const [key, entry] of Object.entries(data)) {
    const filePath = entry.path || key;
    const rel = path.isAbsolute(filePath)
      ? path.relative(cwd, filePath).split(path.sep).join('/')
      : filePath.replace(/\\/g, '/');
    const hits: LineHitMap = new Map();
    const stmtMap = entry.statementMap ?? {};
    const counts = entry.s ?? {};

    for (const [id, loc] of Object.entries(stmtMap)) {
      const start = loc.start?.line;
      const end = loc.end?.line ?? start;
      const count = counts[id] ?? 0;
      if (typeof start !== 'number' || typeof end !== 'number') continue;
      for (let ln = start; ln <= end; ln++) {
        hits.set(ln, Math.max(hits.get(ln) ?? 0, count));
      }
    }
    byFile.set(rel, hits);
  }
  return byFile;
}

export function collapseLineNumbers(lines: number[]): LineRange[] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const ranges: LineRange[] = [];
  for (const ln of sorted) {
    const prev = ranges[ranges.length - 1];
    if (prev && prev.end + 1 === ln) prev.end = ln;
    else ranges.push({ start: ln, end: ln });
  }
  return ranges;
}

export function intersectCoverageWithDiff(
  diffs: ChangedFileDiff[],
  coverageByFile: Map<string, LineHitMap>,
): FileCoverageGap[] {
  const gaps: FileCoverageGap[] = [];
  const lowerLookup = new Map<string, LineHitMap>();
  for (const [k, v] of coverageByFile.entries()) {
    lowerLookup.set(k.replace(/\\/g, '/').toLowerCase(), v);
  }

  for (const diff of diffs) {
    const normFile = diff.file.replace(/\\/g, '/');
    const hitMap = coverageByFile.get(normFile) ?? lowerLookup.get(normFile.toLowerCase());
    if (!hitMap) continue;

    let changedTracked = 0;
    let covered = 0;
    const uncoveredLines: number[] = [];

    for (const [lineNum, hits] of hitMap.entries()) {
      const inDiff = diff.changedRanges.some((r) => lineNum >= r.start && lineNum <= r.end);
      if (!inDiff) continue;
      changedTracked++;
      if (hits > 0) covered++;
      else uncoveredLines.push(lineNum);
    }

    if (changedTracked === 0) continue;
    gaps.push({
      file: normFile,
      changedLinesCount: changedTracked,
      coveredChangedLines: covered,
      uncoveredRanges: collapseLineNumbers(uncoveredLines),
      diffCoveragePct: Math.round((covered / changedTracked) * 1000) / 10,
    });
  }

  return gaps.sort((a, b) => a.diffCoveragePct - b.diffCoveragePct);
}

export async function runCoverageDiff(
  runnerExec: CommandRunner,
  opts: {
    cwd: string;
    runner?: RunnerKind;
    baseRef?: string;
    files?: string[];
    lcovPath?: string;
    istanbulJsonPath?: string;
    timeoutMs?: number;
  },
): Promise<CoverageDiffResult> {
  const detected = detectRunners(opts.cwd);
  const kind = opts.runner ?? detected.recommended ?? 'node-test';
  const baseRef = opts.baseRef ?? 'HEAD';
  const diffs = getChangedFileDiffs(opts.cwd, baseRef);

  if (!diffs.length) {
    return {
      cwd: opts.cwd,
      runner: kind,
      baseRef,
      filesAnalyzed: 0,
      overallDiffCoveragePct: null,
      gaps: [],
      skippedReason: 'No changed files found in git diff.',
    };
  }

  let coverageMap: Map<string, LineHitMap> | null = null;
  let testsExitCode: number | undefined;

  if (opts.lcovPath && existsSync(opts.lcovPath)) {
    coverageMap = parseLcov(readFileSync(opts.lcovPath, 'utf8'), opts.cwd);
  } else if (opts.istanbulJsonPath && existsSync(opts.istanbulJsonPath)) {
    coverageMap = parseIstanbulJson(readFileSync(opts.istanbulJsonPath, 'utf8'), opts.cwd);
  } else {
    const tmpCovDir = mkdtempSync(path.join(os.tmpdir(), 'test-pilot-cov-'));
    try {
      const targetFiles = opts.files?.length
        ? opts.files
        : mapChangedFilesToTests(
            opts.cwd,
            diffs.map((d) => d.file),
            { runner: kind },
          );

      const entry = findLocalRunnerEntry(opts.cwd, kind);
      if (kind === 'vitest') {
        if (!entry) throw new TestPilotError('RUNNER_NOT_INSTALLED', 'vitest is not installed.');
        const res = await runnerExec.exec(
          process.execPath,
          [
            entry,
            'run',
            '--coverage',
            '--coverage.reporter=json',
            `--coverage.reportsDirectory=${tmpCovDir}`,
            ...targetFiles,
          ],
          { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 120_000 },
        );
        testsExitCode = res.exitCode;
        const covJson = path.join(tmpCovDir, 'coverage-final.json');
        if (existsSync(covJson)) {
          coverageMap = parseIstanbulJson(readFileSync(covJson, 'utf8'), opts.cwd);
        }
      } else if (kind === 'jest') {
        if (!entry) throw new TestPilotError('RUNNER_NOT_INSTALLED', 'jest is not installed.');
        const res = await runnerExec.exec(
          process.execPath,
          [
            entry,
            '--coverage',
            '--coverageReporters=json',
            `--coverageDirectory=${tmpCovDir}`,
            '--watchAll=false',
            ...targetFiles,
          ],
          { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 120_000 },
        );
        testsExitCode = res.exitCode;
        const covJson = path.join(tmpCovDir, 'coverage-final.json');
        if (existsSync(covJson)) {
          coverageMap = parseIstanbulJson(readFileSync(covJson, 'utf8'), opts.cwd);
        }
      } else if (kind === 'node-test') {
        const res = await runnerExec.exec(
          process.execPath,
          ['--test', '--experimental-test-coverage', '--test-reporter=lcov', ...targetFiles],
          { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 120_000 },
        );
        testsExitCode = res.exitCode;
        coverageMap = parseLcov(res.stdout, opts.cwd);
      } else {
        throw new TestPilotError(
          'UNSUPPORTED_COVERAGE_RUNNER',
          `Automatic coverage collection is not supported for ${kind}; pass lcovPath or istanbulJsonPath.`,
        );
      }
    } finally {
      rmSync(tmpCovDir, { recursive: true, force: true });
    }
  }

  if (!coverageMap || coverageMap.size === 0) {
    return {
      cwd: opts.cwd,
      runner: kind,
      baseRef,
      filesAnalyzed: 0,
      overallDiffCoveragePct: null,
      gaps: [],
      skippedReason: 'No coverage data was produced by the runner.',
    };
  }

  const gaps = intersectCoverageWithDiff(diffs, coverageMap);
  const totalLines = gaps.reduce((sum, g) => sum + g.changedLinesCount, 0);
  const totalCovered = gaps.reduce((sum, g) => sum + g.coveredChangedLines, 0);

  return {
    cwd: opts.cwd,
    runner: kind,
    baseRef,
    filesAnalyzed: gaps.length,
    overallDiffCoveragePct: totalLines > 0 ? Math.round((totalCovered / totalLines) * 1000) / 10 : null,
    gaps,
    ...(testsExitCode !== undefined ? { testsExitCode } : {}),
  };
}
