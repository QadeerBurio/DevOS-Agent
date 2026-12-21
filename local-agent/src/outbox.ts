import fs from 'node:fs/promises';
import path from 'node:path';
import type { ExecutionOutcome } from '@devos/shared';

/**
 * Durable store of finished-but-unacknowledged results. A result is written
 * before it is sent and deleted only after the backend acknowledges it, so a
 * disconnect or a crash between finishing and reporting loses nothing.
 */
export class Outbox {
  constructor(private readonly dir: string) {}

  private file(taskId: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) throw new Error('bad task id');
    return path.join(this.dir, `${taskId}.json`);
  }

  async put(outcome: ExecutionOutcome): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = this.file(outcome.taskId) + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(outcome));
    await fs.rename(tmp, this.file(outcome.taskId));
  }

  async remove(taskId: string): Promise<void> {
    await fs.rm(this.file(taskId), { force: true });
  }

  async all(): Promise<ExecutionOutcome[]> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const out: ExecutionOutcome[] = [];
    for (const n of names.filter((n) => n.endsWith('.json'))) {
      try {
        out.push(JSON.parse(await fs.readFile(path.join(this.dir, n), 'utf8')));
      } catch {
        /* corrupt file: leave it for inspection */
      }
    }
    return out;
  }
}
