import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { validateGitRef } from './safety.js';
import type { ChangedFileDiff, LineRange, RunnerKind } from './types.js';

function runGit(args: string[], cwd: string): string {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

export function parseUnifiedZeroDiff(diffText: string): ChangedFileDiff[] {
  const byFile = new Map<string, LineRange[]>();
  let currentFile: string | null = null;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      if (!byFile.has(currentFile)) byFile.set(currentFile, []);
    } else if (line.startsWith('+++ /dev/null')) {
      currentFile = null;
    } else if (currentFile && line.startsWith('@@ ')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const count = m[2] === undefined ? 1 : Number(m[2]);
        if (count > 0) {
          byFile.get(currentFile)!.push({ start, end: start + count - 1 });
        }
      }
    }
  }

  return [...byFile.entries()]
    .filter(([, ranges]) => ranges.length > 0)
    .map(([file, changedRanges]) => ({ file, changedRanges }));
}

export function getChangedFileDiffs(cwd: string, baseRef = 'HEAD'): ChangedFileDiff[] {
  const safeRef = validateGitRef(baseRef);
  const diff = runGit(['diff', '--unified=0', safeRef], cwd);
  const parsed = parseUnifiedZeroDiff(diff);

  const untracked = runGit(['ls-files', '--others', '--exclude-standard'], cwd)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const existing = new Set(parsed.map((p) => p.file));
  for (const file of untracked) {
    if (!existing.has(file)) {
      parsed.push({ file, changedRanges: [{ start: 1, end: 1_000_000 }] });
    }
  }
  return parsed;
}

const TEST_FILE_RE = /(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?)$|__tests__\/.+\.[cm]?[jt]sx?$)/i;
const ALWAYS_IGNORED_DIRS = new Set(['node_modules', '.git', '.next', 'coverage', '.turbo', '.cache']);

function projectRunsDistTests(cwd: string): boolean {
  const pkgPath = path.join(cwd, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    return /\bdist[\\/]/.test(pkg.scripts?.test ?? '');
  } catch {
    return false;
  }
}

function walkTestFiles(
  dir: string,
  root: string,
  out: string[],
  skipDirs: Set<string>,
  depth = 0,
): void {
  if (depth > 8 || !existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (ALWAYS_IGNORED_DIRS.has(entry.name) || skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(full, root, out, skipDirs, depth + 1);
    } else {
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (TEST_FILE_RE.test(rel)) out.push(rel);
    }
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function moduleStems(file: string): string[] {
  const clean = file.replace(/\\/g, '/');
  const base = path.basename(clean).replace(/\.[cm]?[jt]sx?$/i, '');
  const stems: string[] = [];
  if (base && base !== 'index') {
    stems.push(base.toLowerCase());
  } else if (base === 'index') {
    const parentDir = path.basename(path.dirname(clean));
    if (parentDir && parentDir !== '.' && parentDir !== 'src') {
      stems.push(parentDir.toLowerCase());
    }
  }
  return stems;
}

/**
 * Maps changed source/test files to candidate test files cleanly across both source-TS runners
 * (vitest/jest/playwright) and compiled-dist `node --test` projects, with import-scan fallback.
 */
export function mapChangedFilesToTests(
  cwd: string,
  changedFiles: string[],
  opts: { runner?: RunnerKind } = {},
): string[] {
  const useDist = opts.runner === 'node-test' && projectRunsDistTests(cwd);
  const skipDirs = useDist ? new Set(['src', 'build']) : new Set(['dist', 'build']);

  const allTests: string[] = [];
  walkTestFiles(cwd, cwd, allTests, skipDirs);

  // Filter extensions for compiled-dist node:test mode (only .js/.mjs/.cjs)
  const candidateTests = useDist
    ? allTests.filter((t) => /\.[cm]?js$/i.test(t))
    : allTests;

  const matched = new Set<string>();
  const changedStems = new Set<string>();

  for (const raw of changedFiles) {
    const file = raw.replace(/\\/g, '/');
    if (TEST_FILE_RE.test(file)) {
      if (useDist && file.startsWith('src/') && /\.[cm]?tsx?$/i.test(file)) {
        const compiled = file.replace(/^src\//, 'dist/').replace(/\.[cm]?tsx?$/i, '.js');
        if (existsSync(path.join(cwd, compiled))) {
          matched.add(compiled);
          continue;
        }
      }
      if (!useDist || /\.[cm]?js$/i.test(file)) {
        if (existsSync(path.join(cwd, file))) {
          matched.add(file);
          continue;
        }
      }
    }
    for (const stem of moduleStems(file)) {
      changedStems.add(stem);
      for (const t of candidateTests) {
        const tBase = path.basename(t).toLowerCase();
        if (
          tBase.startsWith(`${stem}.test.`) ||
          tBase.startsWith(`${stem}.spec.`) ||
          tBase === `${stem}.js` ||
          tBase === `${stem}.ts`
        ) {
          matched.add(t);
        }
      }
    }
  }

  // Fallback: if stem matching found nothing, scan candidate test files for imports referencing changed stems
  if (!matched.size && changedStems.size) {
    for (const t of candidateTests.slice(0, 150)) {
      try {
        const src = readFileSync(path.join(cwd, t), 'utf8').slice(0, 8192);
        for (const stem of changedStems) {
          const importRe = new RegExp(`['"][^'"]*/${escapeRegExp(stem)}(?:\\.[cm]?[jt]s)?['"]`, 'i');
          if (importRe.test(src)) {
            matched.add(t);
            break;
          }
        }
      } catch {
        // ignore unreadable test file
      }
    }
  }

  return [...matched].sort();
}
