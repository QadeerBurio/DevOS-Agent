import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runShell, git, gitMaybe } from '@devos/engine';

export const AGENT_VERSION = '0.2.0';

/** Compare dotted versions numerically. */
export function isNewer(latest: string, current: string): boolean {
  const a = latest.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** Exit code that tells a service manager (NSSM, pm2, systemd) to restart the agent. */
export const RESTART_EXIT_CODE = 75;

/**
 * Self-update from the git checkout the agent runs from. Fast-forward only:
 * if the checkout has local changes or diverged, nothing is touched and the
 * reason is returned.
 */
export async function selfUpdate(log: (m: string) => void): Promise<{ updated: boolean; reason?: string }> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const top = await gitMaybe(['rev-parse', '--show-toplevel'], { cwd: repoRoot });
  if (!top) return { updated: false, reason: 'agent is not running from a git checkout' };
  const dirty = await git(['status', '--porcelain', '--untracked-files=no'], { cwd: top });
  if (dirty) return { updated: false, reason: 'checkout has local changes' };
  const before = await git(['rev-parse', 'HEAD'], { cwd: top });
  try {
    await git(['pull', '--ff-only'], { cwd: top, timeoutMs: 300_000 });
  } catch (e) {
    return { updated: false, reason: `git pull --ff-only failed: ${(e as Error).message}` };
  }
  const after = await git(['rev-parse', 'HEAD'], { cwd: top });
  if (after === before) return { updated: false, reason: 'already up to date' };
  log(`updated ${before.slice(0, 8)} -> ${after.slice(0, 8)}; installing and building`);
  for (const cmd of ['npm ci', 'npm run build:packages', 'npm run build -w @devos/local-agent']) {
    const r = await runShell(cmd, { cwd: top, timeoutMs: 900_000 });
    if (r.exitCode !== 0) return { updated: false, reason: `${cmd} failed: ${(r.stderr || r.stdout).slice(-500)}` };
  }
  return { updated: true };
}
