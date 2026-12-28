import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Db } from '../db/db';
import { localDate, maskPii } from '../common/util';
import { EventsService } from './events.service';
import { JobsService } from './jobs.service';
import { SettingsService } from './settings.service';
import { AutomationService } from '../modules/automation/automation.service';

/**
 * Background worker: outbox dispatcher, job runner and scheduler.
 * Runs inline in the API process by default (WORKER_INLINE=true) or as a separate process (npm run worker).
 * Failures here never block users from working in the CRM.
 */
@Injectable()
export class WorkerService implements OnApplicationShutdown {
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private wakeRequested = false;
  private busy = false;

  constructor(
    private db: Db,
    private jobs: JobsService,
    private automation: AutomationService,
    private settings: SettingsService,
    private events: EventsService,
  ) {}

  start(opts: { schedule?: boolean } = { schedule: true }) {
    if (this.running) return;
    this.running = true;
    this.events.onEmitted(() => this.wake());
    this.timers.push(setInterval(() => this.loop(), 1000));
    if (opts.schedule !== false) {
      this.timers.push(setInterval(() => this.schedule().catch((e) => this.log('schedule', e)), 30000));
      setTimeout(() => this.schedule().catch((e) => this.log('schedule', e)), 3000);
      this.timers.push(setInterval(() => this.jobs.cleanup().catch(() => undefined), 6 * 3600000));
    }
    console.log('[worker] started (outbox dispatcher, job runner' + (opts.schedule !== false ? ', scheduler)' : ')'));
  }

  wake() {
    this.wakeRequested = true;
    setImmediate(() => this.loop());
  }

  /** Drain outbox + due jobs (used by the timer and directly by tests). */
  async drain(maxRounds = 20) {
    for (let i = 0; i < maxRounds; i++) {
      const a = await this.automation.dispatchPending();
      const b = await this.jobs.tick();
      if (!a && !b) break;
    }
  }

  private async loop() {
    if (this.busy) return;
    this.busy = true;
    try {
      do {
        this.wakeRequested = false;
        await this.drain(5);
      } while (this.wakeRequested);
    } catch (e) {
      this.log('loop', e);
    } finally {
      this.busy = false;
    }
  }

  /** Enqueue periodic work with idempotency keys so multiple workers never double-schedule. */
  async schedule() {
    const now = new Date();
    const minuteKey = now.toISOString().slice(0, 16);
    await this.jobs.enqueue('automation.scan', {}, { idempotencyKey: `scan:${minuteKey}`, maxAttempts: 1 });
    await this.jobs.recoverStale();
    await this.jobs.enqueue('payment.reminders', {}, { idempotencyKey: `payrem:${minuteKey.slice(0, 15)}`, maxAttempts: 1 });
    await this.jobs.enqueue('outreach.sync_all', {}, { idempotencyKey: `outreach:${minuteKey.slice(0, 13)}`, maxAttempts: 1 });
    const wh = await this.settings.workingHours();
    const digest = await this.settings.get('digest');
    const today = localDate(now, wh.timezone);
    const hourLocal = parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: wh.timezone, hour: '2-digit', hourCycle: 'h23' }).format(now), 10);
    if (digest.enabled && hourLocal >= digest.hour_local) {
      await this.jobs.enqueue('automation.daily', { date: today }, { idempotencyKey: `daily:${today}` });
    }
    if (hourLocal >= 2) await this.jobs.enqueue('revenue.reconcile_all', {}, { idempotencyKey: `reconcile:${today}` });
  }

  private log(where: string, e: any) {
    console.error(JSON.stringify({ level: 'error', component: 'worker', where, error: maskPii(String(e?.stack ?? e)) }));
  }

  onApplicationShutdown() {
    this.timers.forEach((t) => clearInterval(t));
    this.running = false;
  }
}
