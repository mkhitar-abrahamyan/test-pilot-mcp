import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DetectedRunnerInfo, RunnerKind } from './types.js';

interface PackageJsonShape {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const JS_ENTRY_CANDIDATES: Record<Exclude<RunnerKind, 'node-test'>, string[]> = {
  vitest: ['node_modules/vitest/vitest.mjs', 'node_modules/vitest/dist/cli.js'],
  jest: ['node_modules/jest/bin/jest.js', 'node_modules/jest-cli/bin/jest.js'],
  playwright: ['node_modules/@playwright/test/cli.js', 'node_modules/playwright/cli.js'],
};

export function findLocalRunnerEntry(cwd: string, runner: RunnerKind): string | null {
  if (runner === 'node-test') return process.execPath;
  const candidates = JS_ENTRY_CANDIDATES[runner];
  for (let dir = path.resolve(cwd); ; ) {
    for (const rel of candidates) {
      const full = path.join(dir, rel);
      if (existsSync(full)) return full;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function detectRunners(cwd: string): DetectedRunnerInfo {
  const pkgPath = path.join(cwd, 'package.json');
  let pkg: PackageJsonShape = {};
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageJsonShape;
    } catch {
      pkg = {};
    }
  }

  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const scripts = pkg.scripts ?? {};
  const testScripts = Object.fromEntries(
    Object.entries(scripts).filter(([k, v]) => /test|e2e|spec|check/i.test(k) || /vitest|jest|playwright|node --test/i.test(v)),
  );
  const scriptsJoined = Object.values(scripts).join('\n');

  const detected: RunnerKind[] = [];
  const localBinaries: Partial<Record<RunnerKind, string>> = {};

  const checkAdd = (kind: RunnerKind, present: boolean) => {
    const bin = findLocalRunnerEntry(cwd, kind);
    if (bin) localBinaries[kind] = bin;
    if (present || (kind !== 'node-test' && Boolean(bin))) {
      detected.push(kind);
    }
  };

  checkAdd('vitest', Boolean(allDeps.vitest) || /\bvitest\b/.test(scriptsJoined));
  checkAdd('jest', Boolean(allDeps.jest) || /\bjest\b/.test(scriptsJoined));
  checkAdd(
    'playwright',
    Boolean(allDeps['@playwright/test']) ||
      existsSync(path.join(cwd, 'playwright.config.ts')) ||
      existsSync(path.join(cwd, 'playwright.config.js')) ||
      /\bplaywright\s+test\b/.test(scriptsJoined),
  );
  checkAdd('node-test', /\bnode\s+--test\b/.test(scriptsJoined));

  if (!detected.length) {
    detected.push('node-test');
    localBinaries['node-test'] = process.execPath;
  }

  // Prefer the runner explicitly referenced in scripts.test, else first detected
  const mainTestScript = scripts.test ?? '';
  let recommended: RunnerKind | null = detected[0] ?? null;
  if (/\bvitest\b/.test(mainTestScript) && detected.includes('vitest')) recommended = 'vitest';
  else if (/\bjest\b/.test(mainTestScript) && detected.includes('jest')) recommended = 'jest';
  else if (/\bplaywright\b/.test(mainTestScript) && detected.includes('playwright')) recommended = 'playwright';
  else if (/\bnode\s+--test\b/.test(mainTestScript) && detected.includes('node-test')) recommended = 'node-test';

  return {
    cwd,
    packageName: pkg.name ?? null,
    detected,
    recommended,
    scripts: testScripts,
    localBinaries,
  };
}
