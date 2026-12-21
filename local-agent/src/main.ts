import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { SOCKET_EVENTS, type ExecutionEvent, type ExecutionJob, type ExecutionOutcome } from '@devos/shared';
import { ClaudeCodeProvider, runPipeline, WorkspaceManager, type AgentProvider } from '@devos/engine';
import { loadConfig, type AgentConfig } from './config.js';
import { Outbox } from './outbox.js';

/** Refusals that clear by themselves; any other refusal (path not allowed, wrong mode) is permanent. */
const TRANSIENT_REJECTIONS = new Set(['already running', 'updating', 'at capacity']);
import { AGENT_VERSION as VERSION, isNewer, RESTART_EXIT_CODE, selfUpdate } from './updater.js';

const log = (level: 'info' | 'warn' | 'error', msg: string, extra?: unknown) =>
  console[level === 'info' ? 'log' : level](`${new Date().toISOString()} [${level}] ${msg}`, extra ?? '');

/**
 * The local agent (spec §12): receives authorised jobs for this machine, runs
 * them in git worktrees under its own workspace root, streams events, and
 * reports results. It exposes no filesystem API: the only thing the backend
 * can ask for is "run this task", for a project inside DEVOS_ALLOWED_ROOTS.
 */
export class LocalAgent {
  private socket?: Socket;
  private readonly running = new Map<string, AbortController>();
  private readonly workspaces: WorkspaceManager;
  private readonly outbox: Outbox;
  private updatePending = false;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly provider: AgentProvider = new ClaudeCodeProvider({ model: cfg.model }),
  ) {
    this.workspaces = new WorkspaceManager(cfg.workspaceRoot, cfg.allowedRoots);
    this.outbox = new Outbox(path.join(cfg.stateDir, 'outbox'));
  }

  start(): void {
    const socket = io(`${this.cfg.serverUrl.replace(/\/$/, '')}/agents`, {
      auth: { token: this.cfg.token },
      reconnection: true,
      reconnectionDelayMax: 30_000,
      transports: ['websocket'],
    });
    this.socket = socket;

    socket.on('connect', async () => {
      log('info', `connected to ${this.cfg.serverUrl}`);
      socket.emit(
        SOCKET_EVENTS.machineHello,
        {
          platform: `${os.platform()} ${os.release()}`,
          version: VERSION,
          allowedRoots: this.cfg.allowedRoots,
          runningTaskIds: [...this.running.keys()],
        },
        (info?: { latestAgentVersion?: string }) => {
          if (info?.latestAgentVersion && isNewer(info.latestAgentVersion, VERSION)) {
            log('warn', `agent update available: ${VERSION} -> ${info.latestAgentVersion}`);
            this.updatePending = process.env.DEVOS_AUTO_UPDATE === '1';
            void this.maybeUpdate();
          }
        },
      );
      await this.flushOutbox();
    });
    socket.on('connect_error', (err) => log('warn', `connection failed: ${err.message}`));
    socket.on('disconnect', (reason) => log('warn', `disconnected: ${reason}`));

    socket.on(SOCKET_EVENTS.jobOffer, (job: ExecutionJob, ack: (accepted: boolean, info?: { reason: string; permanent: boolean }) => void) => {
      const reason = this.rejectReason(job);
      if (reason) {
        log('warn', `rejected job ${job.taskId}: ${reason}`);
        return ack(false, { reason, permanent: !TRANSIENT_REJECTIONS.has(reason) });
      }
      ack(true);
      void this.run(job);
    });

    socket.on(SOCKET_EVENTS.jobCancel, ({ taskId, reason }: { taskId: string; reason?: 'cancel' | 'pause' }) => {
      const ctrl = this.running.get(taskId);
      if (ctrl) {
        log('info', `${reason === 'pause' ? 'pausing' : 'cancelling'} ${taskId}`);
        ctrl.abort(reason); // the pipeline removes the workspace only for 'cancel'
      }
    });
  }

  /** Why this machine will not take the job; see TRANSIENT_REJECTIONS for the retry-later ones. */
  private rejectReason(job: ExecutionJob): string | undefined {
    if (job.mode !== 'local') return 'not a local job';
    if (this.running.has(job.taskId)) return 'already running';
    if (this.updatePending) return 'updating';
    if (this.running.size >= this.cfg.maxConcurrent) return 'at capacity';
    if (!job.config.localPath) return 'no local path';
    try {
      this.workspaces.assertLocalPathAllowed(job.config.localPath);
    } catch (e) {
      return (e as Error).message;
    }
    return undefined;
  }

  private async run(job: ExecutionJob): Promise<void> {
    const ctrl = new AbortController();
    this.running.set(job.taskId, ctrl);
    log('info', `running task ${job.taskId}: ${job.title}`);
    let outcome: ExecutionOutcome;
    try {
      outcome = await runPipeline(
        job,
        {
          provider: this.provider,
          workspaces: this.workspaces,
          // Ask the backend; the developer decides in the dashboard. No answer = denied.
          requestApproval: async (r) => {
            if (!this.socket?.connected) return false;
            try {
              return Boolean(await this.socket.timeout(16 * 60_000).emitWithAck(SOCKET_EVENTS.jobApproval, r));
            } catch {
              return false;
            }
          },
          emit: (e: ExecutionEvent) => {
            if (e.kind !== 'agent_message') log('info', `[${job.taskId}] ${e.kind}: ${e.message.slice(0, 200)}`);
            this.socket?.emit(SOCKET_EVENTS.jobEvent, e);
          },
        },
        ctrl.signal,
      );
    } catch (e) {
      outcome = { taskId: job.taskId, status: 'failed', agentRuns: [], checks: [], repairAttempts: 0, error: (e as Error).message };
    } finally {
      this.running.delete(job.taskId);
    }
    log('info', `task ${job.taskId} finished: ${outcome.status}${outcome.error ? ` (${outcome.error})` : ''}`);
    await this.outbox.put(outcome);
    await this.flushOutbox();
    await this.maybeUpdate();
  }

  /** Self-update only when idle and opted in (DEVOS_AUTO_UPDATE=1). */
  private async maybeUpdate(): Promise<void> {
    if (!this.updatePending || this.running.size > 0) return;
    const r = await selfUpdate((m) => log('info', m));
    if (r.updated) {
      log('info', 'update installed; exiting for restart');
      await this.stop();
      process.exit(RESTART_EXIT_CODE);
    }
    log('warn', `self-update skipped: ${r.reason}`);
    this.updatePending = false;
  }

  private async flushOutbox(): Promise<void> {
    if (!this.socket?.connected) return;
    for (const outcome of await this.outbox.all()) {
      try {
        const ok = await this.socket.timeout(30_000).emitWithAck(SOCKET_EVENTS.jobResult, outcome);
        if (ok) await this.outbox.remove(outcome.taskId);
      } catch {
        log('warn', `result for ${outcome.taskId} not acknowledged yet; will retry on reconnect`);
      }
    }
  }

  async stop(): Promise<void> {
    for (const c of this.running.values()) c.abort();
    this.socket?.close();
  }
}

// fileURLToPath decodes %20 etc.; a raw URL pathname breaks in folders with spaces.
const stripExt = (p: string) => path.resolve(p).replace(/\.(ts|js)$/, '').toLowerCase();
const isMain = Boolean(process.argv[1]) && stripExt(process.argv[1]!) === stripExt(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const agent = new LocalAgent(loadConfig());
    agent.start();
    const stop = async () => {
      await agent.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
  } catch (e) {
    log('error', (e as Error).message);
    process.exit(1);
  }
}
