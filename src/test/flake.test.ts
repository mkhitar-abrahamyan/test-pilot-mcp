import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { detectFlakes } from '../flake.js';
import { NodeCommandRunner } from '../runner-exec.js';

describe('test-pilot flake detector', () => {
  let dir: string;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-pilot-flake-'));
    // Test script that flips pass/fail based on a counter file
    fs.writeFileSync(
      path.join(dir, 'flaky.test.mjs'),
      `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

it('fails on odd runs', () => {
  const counterFile = path.join(process.cwd(), 'counter.txt');
  const count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) + 1 : 1;
  fs.writeFileSync(counterFile, String(count), 'utf8');
  assert.equal(count % 2, 0, 'odd run failure');
});
`,
      'utf8',
    );
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('AC8: detects flaky test, computes passRate, and clusters failure signatures', async () => {
    const res = await detectFlakes(new NodeCommandRunner(), {
      cwd: dir,
      runner: 'node-test',
      files: ['flaky.test.mjs'],
      runs: 4,
    });

    assert.equal(res.runs, 4);
    assert.equal(res.passedRuns, 2);
    assert.equal(res.failedRuns, 2);
    assert.equal(res.passRate, 50);
    assert.equal(res.flaky, true);
    assert.ok(res.failureSignatures.length >= 1);
    assert.equal(res.failureSignatures[0].count, 2);
  });
});
