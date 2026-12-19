import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fileURLToPath } from 'node:url';
import { createTestPilotServer } from '../server.js';

describe('test-pilot-mcp E2E over InMemoryTransport', () => {
  let repoDir: string;
  let client: Client;

  before(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-pilot-e2e-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'fixture-repo', type: 'module', scripts: { test: 'node --test' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'math.mjs'),
      'export function add(a, b) {\n  return a + b;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'math.test.mjs'),
      `import assert from 'node:assert/strict';
import { it } from 'node:test';
import { add } from './math.mjs';

it('adds correctly', () => {
  assert.equal(add(2, 3), 5);
});
it('intentional failure', () => {
  assert.equal(add(2, 2), 99);
});
`,
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    // Edit math.mjs so changedOnly picks up math.test.mjs and coverage_diff inspects the new hunk
    fs.writeFileSync(
      path.join(repoDir, 'math.mjs'),
      'export function add(a, b) {\n  return a + b;\n}\nexport function unused(x) {\n  if (x > 10) return x * 2;\n  return x;\n}\n',
      'utf8',
    );

    const server = createTestPilotServer({ workspaceRoot: repoDir });
    client = new Client({ name: 'test-pilot-e2e', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
  });

  after(async () => {
    await client.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('AC7, AC8, AC9: lists tools, previews affected tests, runs changedOnly, computes diff coverage, and blocks absolute/relative traversal', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of ['test_detect', 'test_list_affected', 'test_run', 'test_coverage_diff', 'test_flake']) {
      assert.ok(names.includes(expected), `Missing tool: ${expected}`);
    }

    const detectRes = await client.callTool({ name: 'test_detect', arguments: {} });
    const detected = JSON.parse((detectRes.content as Array<{ text: string }>)[0].text);
    assert.equal(detected.recommended, 'node-test');

    const affectedRes = await client.callTool({ name: 'test_list_affected', arguments: {} });
    assert.equal(affectedRes.isError, undefined);
    const affected = JSON.parse((affectedRes.content as Array<{ text: string }>)[0].text);
    assert.deepEqual(affected.changedFiles, ['math.mjs']);
    assert.deepEqual(affected.matchedTests, ['math.test.mjs']);

    const runRes = await client.callTool({
      name: 'test_run',
      arguments: { changedOnly: true },
    });
    assert.equal(runRes.isError, undefined);
    const run = JSON.parse((runRes.content as Array<{ text: string }>)[0].text);
    assert.equal(run.passed, 1);
    assert.equal(run.failed, 1);
    assert.equal(run.failures.length, 1);
    assert.match(run.failures[0].test, /intentional failure/);

    const covRes = await client.callTool({
      name: 'test_coverage_diff',
      arguments: { files: ['math.test.mjs'] },
    });
    assert.equal(covRes.isError, undefined);
    const cov = JSON.parse((covRes.content as Array<{ text: string }>)[0].text);
    assert.equal(cov.filesAnalyzed, 1);
    assert.equal(cov.testsExitCode, 1);
    assert.ok(cov.gaps[0].uncoveredRanges.length >= 1);

    const escapeRes = await client.callTool({
      name: 'test_run',
      arguments: { cwd: '../..' },
    });
    assert.equal(escapeRes.isError, true);

    const absPath = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
    const absCovRes = await client.callTool({
      name: 'test_coverage_diff',
      arguments: { lcovPath: absPath },
    });
    assert.equal(absCovRes.isError, true);
  });

  it('spawns compiled dist/index.js over real stdio JSON-RPC cleanly', async () => {
    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');
    const stdioClient = new Client({ name: 'test-pilot-stdio-smoke', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { ...process.env, TEST_PILOT_ROOT: repoDir } as Record<string, string>,
    });
    try {
      await stdioClient.connect(transport);
      const { tools } = await stdioClient.listTools();
      assert.ok(tools.some((t) => t.name === 'test_run'));
    } finally {
      await stdioClient.close();
    }
  });
});
