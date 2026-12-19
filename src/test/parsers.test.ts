import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseNodeTap, parsePlaywrightJson, parseVitestOrJestJson, runTests } from '../runner-exec.js';
import type { CommandResult, CommandRunner } from '../types.js';

describe('test-pilot runner output parsers', () => {
  it('AC7: parses Vitest/Jest JSON into structured failures with file, line, expected, actual', () => {
    const sample = JSON.stringify({
      numPassedTests: 3,
      numFailedTests: 1,
      numPendingTests: 1,
      testResults: [
        {
          name: 'C:\\repo\\src\\math.test.ts',
          status: 'failed',
          assertionResults: [
            {
              fullName: 'math adds numbers',
              status: 'failed',
              ancestorTitles: ['math'],
              location: { line: 12 },
              failureMessages: [
                '\u001b[31mAssertionError: expected 3 to be 4\u001b[0m\nExpected: 4\nReceived: 3\n    at C:\\repo\\src\\math.test.ts:12:15',
              ],
            },
          ],
        },
      ],
    });

    const parsed = parseVitestOrJestJson(sample);
    assert.equal(parsed.passed, 3);
    assert.equal(parsed.failed, 1);
    assert.equal(parsed.skipped, 1);
    assert.equal(parsed.failures.length, 1);
    assert.equal(parsed.failures[0].line, 12);
    assert.equal(parsed.failures[0].expected, '4');
    assert.equal(parsed.failures[0].actual, '3');
    assert.ok(!parsed.failures[0].message.includes('\u001b'));
  });

  it('AC7: parses Playwright JSON report', () => {
    const sample = JSON.stringify({
      suites: [
        {
          title: 'login.spec.ts',
          file: 'e2e/login.spec.ts',
          specs: [
            {
              title: 'shows dashboard',
              line: 24,
              tests: [
                { status: 'expected', results: [{ status: 'passed' }] },
                {
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      error: {
                        message: 'Expect visible failed\nExpected: visible\nReceived: hidden',
                        location: { file: 'e2e/login.spec.ts', line: 29 },
                        stack: 'Error: Expect visible\n    at e2e/login.spec.ts:29:10',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const parsed = parsePlaywrightJson(sample);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.failed, 1);
    assert.equal(parsed.failures[0].file, 'e2e/login.spec.ts');
    assert.equal(parsed.failures[0].line, 29);
    assert.equal(parsed.failures[0].expected, 'visible');
  });

  it('AC7: parses node --test TAP output including expected/actual and skipped tests', () => {
    const tap = [
      'TAP version 13',
      '    ok 1 - adds properly',
      '    not ok 2 - subtracts properly',
      '      ---',
      '      error: Expected values to be strictly equal',
      '      actual: 1',
      '      expected: 2',
      "      location: 'C:/repo/math.test.js:8:12'",
      '      stack: |-',
      '        at TestContext.<anonymous> (C:/repo/math.test.js:8:12)',
      '      ...',
      '    ok 3 - pending feature # SKIP',
      'not ok 1 - math suite',
      '  ---',
      "  type: 'suite'",
      '  ...',
    ].join('\n');

    const parsed = parseNodeTap(tap);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.failed, 1);
    assert.equal(parsed.skipped, 1);
    assert.equal(parsed.failures[0].line, 8);
    assert.equal(parsed.failures[0].expected, '2');
    assert.equal(parsed.failures[0].actual, '1');
  });

  it('delegates changedOnly to native Vitest --changed and Jest --changedSince flags', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-native-changed-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
      fs.mkdirSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'node_modules', 'jest', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'vitest', 'vitest.mjs'), '', 'utf8');
      fs.writeFileSync(path.join(dir, 'node_modules', 'jest', 'bin', 'jest.js'), '', 'utf8');
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 1;\n', 'utf8');
      execFileSync('git', ['add', 'app.ts'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const a = 2;\n', 'utf8');

      const seenArgs: string[][] = [];
      const mockRunner: CommandRunner = {
        async exec(_exe, args): Promise<CommandResult> {
          seenArgs.push(args);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ numPassedTests: 1, numFailedTests: 0, testResults: [] }),
            stderr: '',
            durationMs: 10,
          };
        },
      };

      const vitestRes = await runTests(mockRunner, { cwd: dir, runner: 'vitest', changedOnly: true, baseRef: 'HEAD' });
      assert.equal(vitestRes.passed, 1);
      assert.ok(seenArgs[0].includes('--changed'));
      assert.ok(seenArgs[0].includes('HEAD'));

      const jestRes = await runTests(mockRunner, { cwd: dir, runner: 'jest', changedOnly: true, baseRef: 'HEAD' });
      assert.equal(jestRes.passed, 1);
      assert.ok(seenArgs[1].includes('--changedSince=HEAD'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
