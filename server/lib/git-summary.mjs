import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runGit(cwd, args, timeoutMs = 4_000) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout.trimEnd();
}

/**
 * Collects a read-only, independent Git verification snapshot for a directory.
 * Never mutates the repository and returns null gracefully if not a git repo.
 */
export async function collectGitSnapshot(targetDir) {
  if (!targetDir || typeof targetDir !== 'string') return null;
  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved)) return null;

  try {
    const repoRoot = await runGit(resolved, ['rev-parse', '--show-toplevel']);
    const [branch, statusShort, diffStat] = await Promise.all([
      runGit(repoRoot, ['branch', '--show-current']).catch(() => ''),
      runGit(repoRoot, ['status', '--short']).catch(() => ''),
      runGit(repoRoot, ['diff', '--stat']).catch(() => ''),
    ]);

    const changedFiles = statusShort
      ? statusShort
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(0, 50)
      : [];

    return {
      isGitRepo: true,
      repoRoot,
      branch: branch || '(detached)',
      clean: changedFiles.length === 0,
      changedCount: changedFiles.length,
      changedFiles,
      diffStat: diffStat || '',
    };
  } catch {
    return null;
  }
}
