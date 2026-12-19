import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export class TestPilotError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TestPilotError';
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const GIT_REF_RE = /^[a-zA-Z0-9._/@^~-]+$/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function realOrResolve(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function norm(p: string): string {
  const r = realOrResolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function resolveContainedPath(workspaceRoot: string, targetPath?: string): string {
  const rootReal = realOrResolve(path.resolve(workspaceRoot));
  const raw = targetPath ? path.resolve(rootReal, targetPath) : rootReal;
  const targetReal = realOrResolve(raw);
  const rootCmp = norm(rootReal);
  const targetCmp = norm(targetReal);
  const inside =
    targetCmp === rootCmp ||
    targetCmp.startsWith(rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`);
  if (!inside) {
    throw new TestPilotError(
      'PATH_OUTSIDE_ROOT',
      `Path "${targetPath ?? ''}" escapes workspace root (${rootReal}).`,
    );
  }
  return targetReal;
}

export function validateExistingDir(workspaceRoot: string, targetDir?: string): string {
  const resolved = resolveContainedPath(workspaceRoot, targetDir);
  if (!existsSync(resolved)) {
    throw new TestPilotError('DIR_NOT_FOUND', `Directory does not exist: ${resolved}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new TestPilotError('NOT_A_DIRECTORY', `Path is not a directory: ${resolved}`);
  }
  return resolved;
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || !GIT_REF_RE.test(trimmed)) {
    throw new TestPilotError('INVALID_GIT_REF', `Invalid git ref: "${ref}"`);
  }
  return trimmed;
}

export function validateTestFiles(workspaceRoot: string, cwd: string, files: string[]): string[] {
  return files.map((f) => {
    if (f.startsWith('-')) {
      throw new TestPilotError('INVALID_TEST_FILE', `Test file path cannot start with "-": ${f}`);
    }
    const abs = resolveContainedPath(workspaceRoot, path.resolve(cwd, f));
    return path.relative(cwd, abs).split(path.sep).join('/');
  });
}
