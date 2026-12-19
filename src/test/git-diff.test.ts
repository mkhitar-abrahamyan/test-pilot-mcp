import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { mapChangedFilesToTests } from '../git-diff.js';

describe('test-pilot changed-file to test mapping', () => {
  let distRepo: string;
  let vitestRepo: string;

  before(() => {
    // 1. Compiled-dist node:test repo (like MCP TypeScript packages)
    distRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-dist-map-'));
    fs.writeFileSync(
      path.join(distRepo, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test dist/test/*.test.js' } }),
      'utf8',
    );
    fs.mkdirSync(path.join(distRepo, 'src', 'test'), { recursive: true });
    fs.mkdirSync(path.join(distRepo, 'dist', 'test'), { recursive: true });
    fs.writeFileSync(path.join(distRepo, 'src', 'secrets.ts'), 'export const a = 1;', 'utf8');
    fs.writeFileSync(path.join(distRepo, 'src', 'test', 'secrets.test.ts'), '', 'utf8');
    fs.writeFileSync(path.join(distRepo, 'dist', 'test', 'secrets.test.js'), '', 'utf8');

    // 2. Vitest TS repo with index.ts and import-based test
    vitestRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-vitest-map-'));
    fs.writeFileSync(
      path.join(vitestRepo, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '^3.0.0' } }),
      'utf8',
    );
    fs.mkdirSync(path.join(vitestRepo, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(vitestRepo, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(vitestRepo, 'dist', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(vitestRepo, 'src', 'auth', 'index.ts'), 'export const ok = true;', 'utf8');
    fs.writeFileSync(path.join(vitestRepo, 'src', 'auth', 'auth.test.ts'), '', 'utf8');
    fs.writeFileSync(path.join(vitestRepo, 'dist', 'auth', 'auth.test.js'), '', 'utf8');
    fs.writeFileSync(path.join(vitestRepo, 'src', 'utils', 'helper.ts'), 'export const h = 1;', 'utf8');
    fs.writeFileSync(
      path.join(vitestRepo, 'src', 'integration.test.ts'),
      "import { h } from './utils/helper.js';\nconsole.log(h);\n",
      'utf8',
    );
  });

  after(() => {
    fs.rmSync(distRepo, { recursive: true, force: true });
    fs.rmSync(vitestRepo, { recursive: true, force: true });
  });

  it('maps src/*.ts to compiled dist/test/*.test.js (without duplicating src/*.test.ts) for dist node:test repos', () => {
    const mapped = mapChangedFilesToTests(distRepo, ['src/secrets.ts'], { runner: 'node-test' });
    assert.deepEqual(mapped, ['dist/test/secrets.test.js']);

    const directEdit = mapChangedFilesToTests(distRepo, ['src/test/secrets.test.ts'], {
      runner: 'node-test',
    });
    assert.deepEqual(directEdit, ['dist/test/secrets.test.js']);
  });

  it('excludes dist/ for vitest, matches index.ts via parent folder, and falls back to import scanning', () => {
    const authMapped = mapChangedFilesToTests(vitestRepo, ['src/auth/index.ts'], { runner: 'vitest' });
    assert.deepEqual(authMapped, ['src/auth/auth.test.ts']);

    const importFallback = mapChangedFilesToTests(vitestRepo, ['src/utils/helper.ts'], {
      runner: 'vitest',
    });
    assert.deepEqual(importFallback, ['src/integration.test.ts']);
  });

  it('safely handles Next.js regex-special route filenames like [id].tsx and (auth)/index.ts', () => {
    assert.doesNotThrow(() => {
      mapChangedFilesToTests(vitestRepo, ['src/app/(auth)/[...slug]/page.tsx', 'src/app/users/[id].tsx'], {
        runner: 'vitest',
      });
    });
  });
});
