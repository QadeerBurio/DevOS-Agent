import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';

export interface AgentConfig {
  serverUrl: string;
  token: string;
  /** Only repositories inside these directories may be opened. */
  allowedRoots: string[];
  workspaceRoot: string;
  maxConcurrent: number;
  model?: string;
  stateDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const token = env.DEVOS_MACHINE_TOKEN;
  if (!token) throw new Error('DEVOS_MACHINE_TOKEN is required (create a machine in the dashboard to get one)');
  const allowedRoots = (env.DEVOS_ALLOWED_ROOTS ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));
  if (allowedRoots.length === 0) throw new Error('DEVOS_ALLOWED_ROOTS is required: semicolon-separated project directories this machine may work in');
  const stateDir = path.resolve(env.DEVOS_STATE_DIR ?? path.join(os.homedir(), '.devos-agent'));
  return {
    serverUrl: env.DEVOS_SERVER_URL ?? 'http://localhost:4000',
    token,
    allowedRoots,
    workspaceRoot: path.resolve(env.DEVOS_WORKSPACE_ROOT ?? path.join(stateDir, 'workspaces')),
    maxConcurrent: Math.max(1, Number(env.DEVOS_MAX_CONCURRENT ?? 1)),
    model: env.CLAUDE_MODEL,
    stateDir,
  };
}
