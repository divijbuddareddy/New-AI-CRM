import { Injectable } from '@nestjs/common';
import * as os from 'os';
import { Db } from '../db/db';
import { maskPii, uuid } from '../common/util';

export type JobHandler = (payload: any, job: any) => Promise<any>;

/**
 * Durable job queue on PostgreSQL (FOR UPDATE SKIP LOCKED). Jobs are idempotent (optional unique
 * idempotency_key), observable (jobs table / admin UI), retried with exponential backoff and moved
 * to a dead-letter state after max_attempts for manual replay. Swap for Redis/BullMQ behind this
 * interface if throughput ever requires it.
 */
@Injectable()
export class JobsService {
  private handlers = new Map<string, JobHandler>();
  private workerId = `${os.hostname()}:${process.pid}:${uuid().slice(0, 8)}`;
  constructor(private db: Db) {}

  register(name: string, handler: JobHandler) {
    this.handlers.set(name, handler);
  }

  async enqueue(name: string, payload: any = {}, opts: { runAt?: Date; idempotencyKey?: string; maxAttempts?: number } = {}) {
    const rows = await this.db.query(
      `INSERT INTO jobs (id, name, payload, run_at, max_attempts, idempotency_key) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [uuid(), name, payload, opts.runAt ?? new Date(), opts.maxAttempts ?? 5, opts.idempotencyKey ?? null],
    );
    return rows[0]?.id ?? null;
  }

  /** Claim and run up to `max` due jobs. Returns the number processed. */
  async tick(max = 10): Promise<number> {
    let n = 0;
    for (; n < max; n++) {
      const job = await this.db.one<any>(
        `UPDATE jobs SET status = 'running', locked_at = now(), locked_by = ?, attempts = attempts + 1
          WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_at <= now() ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING *`,
        [this.workerId],
      );
      if (!job) break;
      const handler = this.handlers.get(job.name);
      try {
        if (!handler) throw new Error(`No handler registered for job ${job.name}`);
        await handler(job.payload, job);
        await this.db.query(`UPDATE jobs SET status = 'done', finished_at = now(), last_error = NULL WHERE id = ?`, [job.id]);
      } catch (e: any) {
        const msg = maskPii(String(e?.message ?? e)).slice(0, 2000);
        if (job.attempts >= job.max_attempts) {
          await this.db.query(`UPDATE jobs SET status = 'dead', last_error = ?, finished_at = now() WHERE id = ?`, [msg, job.id]);
        } else {
          const backoffSec = Math.min(3600, 15 * 2 ** (job.attempts - 1));
          await this.db.query(`UPDATE jobs SET status = 'queued', last_error = ?, run_at = now() + (? || ' seconds')::interval WHERE id = ?`, [msg, String(backoffSec), job.id]);
        }
      }
    }
    return n;
  }

  /** Requeue jobs whose worker died mid-run. */
  async recoverStale() {
    await this.db.query(`UPDATE jobs SET status = 'queued', locked_at = NULL WHERE status = 'running' AND locked_at < now() - interval '10 minutes'`);
  }

  async replay(id: string) {
    await this.db.query(`UPDATE jobs SET status = 'queued', run_at = now(), attempts = 0, last_error = NULL WHERE id = ? AND status IN ('dead','failed','done')`, [id]);
  }

  async cleanup() {
    await this.db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < now() - interval '14 days'`);
    await this.db.query(`DELETE FROM outbox_events WHERE status = 'processed' AND processed_at < now() - interval '30 days'`);
  }
}
