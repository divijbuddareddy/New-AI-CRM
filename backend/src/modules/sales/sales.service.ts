import { Injectable, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, can, requirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, forbidden, parse, unprocessable } from '../../common/http';
import { loadScoped } from '../../common/scope';
import { decryptSecret, localDate, maskPii, uuid } from '../../common/util';
import { EventsService, diff } from '../../core/events.service';
import { JobsService } from '../../core/jobs.service';
import { SettingsService } from '../../core/settings.service';
import { ActivitiesService } from '../activities/activities.service';
import { MESSAGE_PROVIDERS } from '../integrations/providers';
import { PIPELINE_STAGES, CAMPAIGN_SOURCES, advanceLeadStage, setLeadStage } from './pipeline';

const money = z.number().min(0).max(999999999999).nullable().optional();

@Injectable()
export class SalesService implements OnModuleInit {
  constructor(
    private db: Db,
    private events: EventsService,
    private jobs: JobsService,
    private settings: SettingsService,
    private activities: ActivitiesService,
  ) {}

  onModuleInit() {
    this.jobs.register('payment.reminders', async () => {
      await this.sendDueReminders();
      await this.sendMeetingReminders();
    });
  }

  // ------------------------------------------------------------------ campaign, stage, values, payment
  async updateSales(user: AuthUser, id: string, body: any) {
    const b = parse(
      z.object({
        campaign_source: z.enum(CAMPAIGN_SOURCES).optional(),
        pipeline_stage: z.enum(PIPELINE_STAGES).optional(),
        quoted_value: money,
        closed_value: money,
        payment_status: z.enum(['not_applicable', 'pending', 'paid']).optional(),
        payment_link: z.string().trim().max(1000).url().regex(/^https?:\/\//i, 'Must start with http:// or https://').nullable().optional(),
      }),
      body,
    );
    const financial = ['quoted_value', 'closed_value', 'payment_status', 'payment_link'].some((k) => k in b);
    if (financial) requirePerm(user, P.DEAL_FINANCIALS);
    if ('campaign_source' in b || 'pipeline_stage' in b) requirePerm(user, P.LEAD_UPDATE);
    const before = await loadScoped<any>(this.db, user, 'lead', id);
    if (before.merged_into_id) throw badRequest('This lead was merged into another lead');
    const stageChange = b.pipeline_stage && b.pipeline_stage !== before.pipeline_stage ? b.pipeline_stage : null;
    if (stageChange && before.converted_deal_id) throw badRequest('This lead is now a deal: change the stage on the deal and the lead follows it');

    const stage = stageChange ?? before.pipeline_stage;
    const value = (k: 'quoted_value' | 'closed_value') => (k in b ? b[k] : before[k]);
    const errors: any[] = [];
    if (stageChange === 'proposal_sent' && value('quoted_value') == null) errors.push({ field: 'quoted_value', message: 'Enter the quoted proposal value' });
    if (stageChange === 'closed_won' && value('closed_value') == null) errors.push({ field: 'closed_value', message: 'Enter the closed deal value' });
    if (b.closed_value != null && stage !== 'closed_won') errors.push({ field: 'closed_value', message: 'A closed value can only be entered once the lead is Closed won' });
    if (errors.length) throw unprocessable('Validation failed', errors);

    return this.db.tx(async () => {
      if (stageChange) {
        await setLeadStage(this.db, id, stageChange);
        await this.activities.insertActivity(user, {
          activity_type: 'status_change',
          direction: 'internal',
          subject: `Pipeline stage: ${before.pipeline_stage} -> ${stageChange}`,
          reference_type: 'lead',
          reference_id: id,
        });
      }
      const patch: any = {};
      for (const k of ['campaign_source', 'quoted_value', 'closed_value', 'payment_status', 'payment_link'] as const) if (k in b) patch[k] = b[k];
      const d = diff(before, patch);
      if (d.changed.length) {
        const sets = d.changed.map((k) => `${k} = ?`);
        if (d.changed.includes('payment_status')) sets.push(patch.payment_status === 'paid' ? 'paid_at = now()' : 'paid_at = NULL');
        await this.db.query(`UPDATE leads SET ${sets.join(', ')}, version = version + 1, updated_by = ?, updated_at = now() WHERE id = ?`, [...d.changed.map((k) => patch[k]), user.id, id]);
      }
      await this.events.audit(user, 'lead', id, 'sales_updated', { pipeline_stage: before.pipeline_stage, ...d.before }, { pipeline_stage: stage, ...d.after });
      return this.db.one('SELECT * FROM leads WHERE id = ?', [id]);
    });
  }

  // ------------------------------------------------------------------ next action (backed by tasks)
  async setNextAction(user: AuthUser, leadId: string, body: any) {
    requirePerm(user, P.TASK_WRITE);
    const b = parse(
      z.object({
        task_id: z.string().uuid().nullable().optional(),
        step: z.string().trim().min(2).max(300),
        owner_id: z.string().uuid(),
        due_in_days: z.number().int().min(0).max(3650).nullable().optional(),
        due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      }),
      body,
    );
    if (b.due_in_days == null && !b.due_date) throw unprocessable('Validation failed', [{ field: 'due_date', message: 'Give a number of days or a due date' }]);
    const lead = await loadScoped<any>(this.db, user, 'lead', leadId);
    if (lead.merged_into_id || lead.lifecycle_status === 'disqualified' || lead.pipeline_stage.startsWith('closed_')) throw badRequest('Next actions apply to active pipeline leads only');
    const owner = await this.db.one<any>('SELECT id FROM users WHERE id = ? AND active AND NOT is_service', [b.owner_id]);
    if (!owner) throw unprocessable('Validation failed', [{ field: 'owner_id', message: 'Choose an active user' }]);
    // Due at 18:00 India time on the target day.
    const day = b.due_date ?? localDate(new Date(Date.now() + b.due_in_days! * 86400000), user.timezone);
    const dueAt = new Date(`${day}T18:00:00+05:30`);
    const ref = lead.converted_deal_id ? { type: 'deal' as const, id: lead.converted_deal_id as string } : { type: 'lead' as const, id: leadId };

    return this.db.tx(async () => {
      // A teammate who owns the action has to be able to open the lead.
      if (owner.id !== lead.owner_id && owner.id !== user.id) {
        requirePerm(user, P.RECORD_SHARE);
        await this.db.query('INSERT INTO record_shares (entity_type, entity_id, user_id, granted_by) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [ref.type, ref.id, owner.id, user.id]);
        if (ref.type === 'deal') await this.db.query(`INSERT INTO record_shares (entity_type, entity_id, user_id, granted_by) VALUES ('lead', ?, ?, ?) ON CONFLICT DO NOTHING`, [leadId, owner.id, user.id]);
      }
      if (b.task_id) {
        const task = await this.db.one<any>(`SELECT id FROM tasks WHERE id = ? AND reference_type = ? AND reference_id = ? AND status = 'open'`, [b.task_id, ref.type, ref.id]);
        if (!task) throw badRequest('That action is no longer open');
        return this.activities.updateTask(user, task.id, { subject: b.step, owner_id: owner.id, due_at: dueAt });
      }
      return (await this.activities.createTask(user, { subject: b.step, owner_id: owner.id, due_at: dueAt, task_type: 'follow_up', priority: 'medium', reference_type: ref.type, reference_id: ref.id })).task;
    });
  }

  // ------------------------------------------------------------------ demo meetings
  async demoMeetings(user: AuthUser, leadId: string) {
    await loadScoped(this.db, user, 'lead', leadId);
    return this.db.query(
      `SELECT m.*, u.full_name AS created_by_name FROM demo_meetings m LEFT JOIN users u ON u.id = m.created_by
        WHERE m.lead_id = ? ORDER BY m.meeting_datetime DESC`,
      [leadId],
    );
  }

  async logDemo(user: AuthUser, leadId: string, body: any) {
    requirePerm(user, P.TASK_WRITE);
    const b = parse(z.object({ meeting_datetime: z.coerce.date(), notes: z.string().trim().min(2).max(20000) }), body);
    if (b.meeting_datetime.getTime() > Date.now() + 5 * 60000) {
      throw unprocessable('Validation failed', [{ field: 'meeting_datetime', message: 'Log demos after they have happened' }]);
    }
    const lead = await loadScoped<any>(this.db, user, 'lead', leadId);
    if (lead.merged_into_id) throw badRequest('This lead was merged into another lead');
    return this.db.tx(async () => {
      const act: any = await this.activities.insertActivity(user, {
        activity_type: 'meeting',
        direction: 'outbound',
        subject: 'Demo meeting',
        body: b.notes,
        occurred_at: b.meeting_datetime,
        reference_type: 'lead',
        reference_id: leadId,
        meta: { demo: true, source: 'manual' },
      });
      await this.db.query(`INSERT INTO demo_meetings (id, lead_id, meeting_datetime, notes, source, created_by) VALUES (?, ?, ?, ?, 'manual', ?)`, [
        act.id, leadId, b.meeting_datetime, b.notes, user.id,
      ]);
      if (lead.converted_deal_id) await this.db.query(`INSERT INTO activity_links (activity_id, reference_type, reference_id) VALUES (?, 'deal', ?) ON CONFLICT DO NOTHING`, [act.id, lead.converted_deal_id]);
      else await advanceLeadStage(this.db, leadId, 'demo_done');
      return act;
    });
  }

  // ------------------------------------------------------------------ payment reminders
  async reminderLog(user: AuthUser, leadId: string) {
    await loadScoped(this.db, user, 'lead', leadId);
    const cfg = await this.settings.get('payment_reminders');
    return {
      enabled: cfg.enabled,
      interval_days: cfg.interval_days,
      max_reminders: cfg.max_reminders,
      email_connected: !!(await this.emailConnection()),
      items: await this.db.query('SELECT id, sent_at, recipient_email, status, error, next_scheduled_at FROM payment_reminder_logs WHERE lead_id = ? ORDER BY sent_at DESC', [leadId]),
    };
  }

  private emailConnection() {
    return this.db.one<any>(`SELECT * FROM integration_connections WHERE kind = 'email' AND status = 'active' ORDER BY created_at LIMIT 1`);
  }

  /** Send every reminder that is due. Stops by itself once a lead is paid or closed. */
  async sendDueReminders() {
    const cfg = await this.settings.get('payment_reminders');
    if (!cfg.enabled) return { sent: 0 };
    const conn = await this.emailConnection();
    if (!conn) return { sent: 0, skipped: 'no active email connection' };
    const interval = cfg.interval_days * 86400000;
    const due = await this.db.query<any>(
      `SELECT l.id, l.full_name, l.email, l.company_name, l.quoted_value, l.payment_link,
              COALESCE(r.attempts, 0) AS attempts, COALESCE(r.sent, 0) AS sent
         FROM leads l
         LEFT JOIN LATERAL (SELECT max(attempt_no) AS attempts, count(*) FILTER (WHERE status <> 'failed')::int AS sent, max(sent_at) AS last_at
                              FROM payment_reminder_logs WHERE lead_id = l.id) r ON TRUE
        WHERE l.pipeline_stage = 'proposal_sent' AND l.payment_status = 'pending' AND l.merged_into_id IS NULL AND l.archived_at IS NULL
          AND l.lifecycle_status <> 'disqualified' AND l.consent_status <> 'opt_out'
          AND l.email IS NOT NULL AND COALESCE(l.payment_link, '') <> ''
          AND COALESCE(r.sent, 0) < ? AND COALESCE(r.last_at, l.proposal_sent_at, l.updated_at) <= ?
        ORDER BY l.proposal_sent_at LIMIT ?`,
      [cfg.max_reminders, new Date(Date.now() - interval), (await this.settings.get('communication')).rate_limit_per_minute],
    );
    let sent = 0;
    for (const lead of due) {
      const logId = uuid();
      // The unique (lead, attempt) pair stops two workers sending the same reminder.
      const claimed = await this.db.query(
        `INSERT INTO payment_reminder_logs (id, lead_id, attempt_no, recipient_email, status) VALUES (?, ?, ?, ?, 'sending') ON CONFLICT (lead_id, attempt_no) DO NOTHING RETURNING id`,
        [logId, lead.id, lead.attempts + 1, lead.email],
      );
      if (!claimed.length) continue;
      const vars: Record<string, string> = {
        name: lead.full_name,
        company: lead.company_name ?? '',
        amount: lead.quoted_value != null ? `INR ${Number(lead.quoted_value).toLocaleString('en-IN')}` : '',
        payment_link: lead.payment_link,
      };
      const render = (s: string) => s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => vars[k] ?? '');
      let body = render(cfg.body);
      if (!body.includes(lead.payment_link)) body += `\n\nPay here: ${lead.payment_link}`;
      const next = new Date(Date.now() + interval);
      try {
        const provider = MESSAGE_PROVIDERS.email[conn.provider];
        const r = await provider.send({ to: lead.email, subject: render(cfg.subject), body, variables: vars }, conn.config, conn.secret_enc ? decryptSecret(conn.secret_enc) : null);
        await this.db.tx(async () => {
          await this.db.query(`UPDATE payment_reminder_logs SET status = 'sent', sent_at = now(), next_scheduled_at = ? WHERE id = ?`, [lead.sent + 1 < cfg.max_reminders ? next : null, logId]);
          await this.activities.insertActivity(null, {
            activity_type: 'email', direction: 'outbound', subject: render(cfg.subject), body, reference_type: 'lead', reference_id: lead.id,
            provider: conn.provider, provider_message_id: r.provider_message_id, meta: { payment_reminder: true },
          });
        });
        sent++;
      } catch (e: any) {
        await this.db.query(`UPDATE payment_reminder_logs SET status = 'failed', error = ?, next_scheduled_at = ? WHERE id = ?`, [maskPii(String(e?.message ?? e)).slice(0, 500), next, logId]);
      }
    }
    return { sent };
  }

  // ------------------------------------------------------------------ meeting reminders
  /** Email the client ahead of each open meeting task. A rescheduled meeting is reminded again. */
  async sendMeetingReminders() {
    const cfg = await this.settings.get('meeting_reminders');
    if (!cfg.enabled) return { sent: 0 };
    const conn = await this.emailConnection();
    if (!conn) return { sent: 0, skipped: 'no active email connection' };
    const tz = (await this.settings.workingHours()).timezone;
    const due = await this.db.query<any>(
      `SELECT t.id AS task_id, t.due_at, t.reference_type, t.reference_id,
              COALESCE(l.full_name, c.full_name) AS name, COALESCE(l.email, c.email) AS email
         FROM tasks t
         LEFT JOIN deals d ON t.reference_type = 'deal' AND d.id = t.reference_id
         LEFT JOIN leads l ON t.reference_type = 'lead' AND l.id = t.reference_id AND l.merged_into_id IS NULL AND l.archived_at IS NULL
         LEFT JOIN contacts c ON c.id = CASE WHEN t.reference_type = 'contact' THEN t.reference_id ELSE d.primary_contact_id END
         LEFT JOIN meeting_reminder_logs r ON r.task_id = t.id AND r.meeting_at = t.due_at
        WHERE t.task_type = 'meeting' AND t.status = 'open' AND t.due_at > now() AND t.due_at <= ?
          AND COALESCE(l.email, c.email) IS NOT NULL AND COALESCE(l.consent_status, c.consent_status, 'unknown') <> 'opt_out'
          AND (r.id IS NULL OR (r.status = 'failed' AND r.attempts < 3))
        ORDER BY t.due_at LIMIT ?`,
      [new Date(Date.now() + cfg.hours_before * 3600000), (await this.settings.get('communication')).rate_limit_per_minute],
    );
    let sent = 0;
    for (const m of due) {
      // The unique (task, meeting time) pair stops two workers sending the same reminder.
      const claimed = await this.db.query<any>(
        `INSERT INTO meeting_reminder_logs (id, task_id, meeting_at, recipient_email, status) VALUES (?, ?, ?, ?, 'sending')
         ON CONFLICT (task_id, meeting_at) DO UPDATE SET status = 'sending', attempts = meeting_reminder_logs.attempts + 1
           WHERE meeting_reminder_logs.status = 'failed' RETURNING id`,
        [uuid(), m.task_id, m.due_at, m.email],
      );
      if (!claimed.length) continue;
      const logId = claimed[0].id;
      const when = new Date(m.due_at).toLocaleString('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
      const vars: Record<string, string> = { name: m.name ?? '', when };
      const render = (s: string) => s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_x, k) => vars[k] ?? '');
      try {
        const r = await MESSAGE_PROVIDERS.email[conn.provider].send(
          { to: m.email, subject: render(cfg.subject), body: render(cfg.body), variables: vars },
          conn.config,
          conn.secret_enc ? decryptSecret(conn.secret_enc) : null,
        );
        await this.db.tx(async () => {
          await this.db.query(`UPDATE meeting_reminder_logs SET status = 'sent', sent_at = now(), error = NULL WHERE id = ?`, [logId]);
          await this.activities.insertActivity(null, {
            activity_type: 'email', direction: 'outbound', subject: render(cfg.subject), body: render(cfg.body),
            reference_type: m.reference_type, reference_id: m.reference_id,
            provider: conn.provider, provider_message_id: r.provider_message_id, meta: { meeting_reminder: true },
          });
        });
        sent++;
      } catch (e: any) {
        await this.db.query(`UPDATE meeting_reminder_logs SET status = 'failed', error = ? WHERE id = ?`, [maskPii(String(e?.message ?? e)).slice(0, 500), logId]);
      }
    }
    return { sent };
  }

  // ------------------------------------------------------------------ campaign dashboard
  /** One block per channel; channels are never added together. */
  async campaignMetrics(user: AuthUser, where: (channel: string) => { sql: string; params: any[] }, range: { from: string; to: string; owner_id?: string }) {
    if (user.scope === 'none') throw forbidden();
    const fin = can(user, P.DEAL_FINANCIALS);
    const channels: any[] = [];
    for (const channel of CAMPAIGN_SOURCES) {
      const w = where(channel);
      const r = await this.db.one<any>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE l.interested_at IS NOT NULL)::int AS interested,
                count(*) FILTER (WHERE l.proposal_sent_at IS NOT NULL)::int AS proposals_sent,
                COALESCE(sum(l.quoted_value) FILTER (WHERE l.pipeline_stage = 'proposal_sent'), 0) AS open_proposal_value,
                COALESCE(sum(l.closed_value) FILTER (WHERE l.pipeline_stage = 'closed_won'), 0) AS closed_value
           FROM leads l WHERE ${w.sql}`,
        w.params,
      );
      // Tool-reported totals are for the whole workspace, so they are not shown against a single owner.
      const activity = range.owner_id
        ? null
        : await this.db.one<any>(
            `SELECT sum(sent)::int AS sent, sum(opens)::int AS opens, sum(clicks)::int AS clicks, sum(replies)::int AS replies
               FROM outreach_daily_stats WHERE channel = ? AND day >= ? AND day <= ? HAVING count(*) > 0`,
            [channel, range.from, range.to],
          );
      channels.push({ channel, ...r, activity: activity ?? null, open_proposal_value: fin ? r.open_proposal_value : null, closed_value: fin ? r.closed_value : null });
    }
    return { channels };
  }
}
