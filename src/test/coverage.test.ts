import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { intersectCoverageWithDiff, parseIstanbulJson, parseLcov } from '../coverage.js';
import { parseUnifiedZeroDiff } from '../git-diff.js';

describe('test-pilot diff-scoped coverage analyzer', () => {
  it('AC8: intersects LCOV and Istanbul coverage strictly with git diff hunks', () => {
    const diff = [
      'diff --git a/src/calc.ts b/src/calc.ts',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -10,0 +11,4 @@',
      '+export function divide(a: number, b: number) {',
      '+  if (b === 0) throw new Error("div0");',
      '+  return a / b;',
      '+}',
    ].join('\n');

    const diffs = parseUnifiedZeroDiff(diff);
    assert.equal(diffs.length, 1);
    assert.deepEqual(diffs[0].changedRanges, [{ start: 11, end: 14 }]);

    const lcov = [
      'SF:src/calc.ts',
      'DA:1,0', // uncovered OUTSIDE diff -> must be ignored!
      'DA:11,2',
      'DA:12,2',
      'DA:13,0', // uncovered INSIDE diff
      'DA:14,0', // uncovered INSIDE diff
      'end_of_record',
    ].join('\n');

    const covMap = parseLcov(lcov, '/repo');
    const gaps = intersectCoverageWithDiff(diffs, covMap);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].changedLinesCount, 4);
    assert.equal(gaps[0].coveredChangedLines, 2);
    assert.equal(gaps[0].diffCoveragePct, 50);
    assert.deepEqual(gaps[0].uncoveredRanges, [{ start: 13, end: 14 }]);

    const istanbul = JSON.stringify({
      '/repo/src/calc.ts': {
        path: '/repo/src/calc.ts',
        statementMap: {
          '0': { start: { line: 1 }, end: { line: 1 } },
          '1': { start: { line: 11 }, end: { line: 12 } },
          '2': { start: { line: 13 }, end: { line: 13 } },
        },
        s: { '0': 0, '1': 3, '2': 0 },
      },
    });
    const istMap = parseIstanbulJson(istanbul, '/repo');
    const istGaps = intersectCoverageWithDiff(diffs, istMap);
    assert.equal(istGaps.length, 1);
    assert.deepEqual(istGaps[0].uncoveredRanges, [{ start: 13, end: 13 }]);
  });

  it('normalizes file:/// URLs in LCOV SF entries on Windows and POSIX', () => {
    const cwd = process.platform === 'win32' ? 'C:\\repo' : '/repo';
    const sfUrl = process.platform === 'win32' ? 'file:///C:/repo/src/calc.ts' : 'file:///repo/src/calc.ts';
    const lcov = `SF:${sfUrl}\nDA:5,1\nDA:6,0\nend_of_record\n`;
    const map = parseLcov(lcov, cwd);
    assert.equal(map.get('src/calc.ts')?.get(5), 1);
    assert.equal(map.get('src/calc.ts')?.get(6), 0);
  });
});
