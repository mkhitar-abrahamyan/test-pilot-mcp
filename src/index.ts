#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { detectRunners } from './detect.js';
import { createTestPilotServer } from './server.js';

function runDoctor(): void {
  const entryPath = fileURLToPath(import.meta.url).replace(/\\/g, '/');
  const root = process.env.TEST_PILOT_ROOT || process.cwd();
  const detected = detectRunners(root);

  console.log('test-pilot-mcp doctor\n');
  console.log(`- Node.js: ${process.version}`);
  console.log(`- Workspace root: ${root}`);
  console.log(`- Detected runners in root: ${detected.detected.join(', ')} (recommended: ${detected.recommended ?? 'none'})`);

  console.log('\nReady-to-paste MCP client config:\n');
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          'test-pilot': {
            command: 'node',
            args: [entryPath],
            env: {
              TEST_PILOT_ROOT: root.replace(/\\/g, '/'),
            },
          },
        },
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  if (process.argv.includes('--doctor')) {
    runDoctor();
    return;
  }

  const server = createTestPilotServer({
    workspaceRoot: process.env.TEST_PILOT_ROOT || process.cwd(),
  });

  const transport = new StdioServerTransport();
  const cleanup = () => process.exit(0);
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await server.connect(transport);
}

main().catch((err) => {
  console.error('test-pilot-mcp fatal error:', err);
  process.exit(1);
});
