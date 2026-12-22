import { Injectable } from '@nestjs/common';
import { Db } from '../../db/db';
import { AuthUser, systemUser } from '../../common/auth';
import { badRequest, notFound } from '../../common/http';
import { addDays, businessMinutesBetween, dateRangeUtc, localDate, maskPii, uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { JobsService } from '../../core/jobs.service';
import { SettingsService } from '../../core/settings.service';
import { ActivitiesService } from '../activities/activities.service';
import { ACTIVE_STATUSES, LeadsService } from '../leads/leads.service';
import { NotificationsService } from '../notifications/notifications.service';

/** Allowlisted automation actions. Anything else is rejected at save time. */
export const ACTION_TYPES = [
  'assign_lead', 'create_task', 'notify', 'update_field', 'set_sla_clock', 'create_handoff', 'call_integration',
  'validate_required', 'digest', 'publish_ai_event',
];
export const CONDITION_OPS = ['eq', 'neq', 'in', 'not_in', 'is_empty', 'not_empty', 'gt', 'gte', 'lt', 'lte', 'contains'];
export const SELECTORS = ['unassigned_leads', 'uncontacted_leads', 'tasks_due', 'proposals_no_response', 'deals_close_overdue', 'nurture_review_due'];
export const NOTIFY_TARGETS = ['owner', 'owner_or_managers', 'managers', 'founders', 'task_owner', 'deal_owner', 'managers_of_deal_owner'];
/** Fields an automation may update (approved list). */
const UPDATABLE_FIELDS: Record<string, { table: string; column: string }> = {
  'lead.channel': { table: 'leads', column: 'channel' },
  'lead.priority': { table: 'leads', column: 'priority' },
  'lead.rating': { table: 'leads', column: 'rating' },
  'lead.region': { table: 'leads', column: 'region' },
  'deal.risks': { table: 'deals', column: 'risks' },
};

export type EventSubscriber = (event: any) => Promise<void>;

interface Ctx {
  event?: any;
  lead?: any;
  deal?: any;
  task?: any;
  proposal?: any;
  settings: any;
}

function getPath(obj: any, path: string) {
  return path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}
export function render(tpl: string, ctx: any): string {
  return String(tpl ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, p) => {
    const v = getPath(ctx, p);
    return v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  });
}

@Injectable()
export class AutomationService {
  private subscribers: EventSubscriber[] = [];
  private dispatching = false;

  constructor(
    private db: Db,
    private settings: SettingsService,
    private events: EventsService,
    private jobs: JobsService,
    private notifications: NotificationsService,
    private leads: LeadsService,
    private activities: ActivitiesService,
  ) {
    this.jobs.register('automation.retry', (p) => this.retryRun(p.run_id));
    this.jobs.register('automation.scan', () => this.runScans());
    this.jobs.register('automation.daily', (p) => this.runDaily(p.date));
  }

  subscribe(s: EventSubscriber) {
    this.subscribers.push(s);
  }

  // ======================================================== outbox dispatcher
  /** Process pending outbox events (rules + integration subscribers). Safe to call concurrently. */
  async dispatchPending(limit = 50): Promise<number> {
    if (this.dispatching) return 0;
    this.dispatching = true;
    try {
      const events = await this.db.query<any>(
        `UPDATE outbox_events SET status = 'processing' WHERE id IN (
           SELECT id FROM outbox_events WHERE status = 'pending' ORDER BY created_at LIMIT ? FOR UPDATE SKIP LOCKED) RETURNING *`,
        [limit],
      );
      events.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      for (const ev of events) {
        try {
          if (!ev.payload?.suppress_automation) await this.processEvent(ev);
          for (const s of this.subscribers) await s(ev);
          await this.db.query(`UPDATE outbox_events SET status = 'processed', processed_at = now(), last_error = NULL WHERE id = ?`, [ev.id]);
        } catch (e: any) {
          const retries = (ev.retry_count ?? 0) + 1;
          await this.db.query(`UPDATE outbox_events SET status = ?, retry_count = ?, last_error = ? WHERE id = ?`, [
            retries >= 5 ? 'failed' : 'pending', retries, maskPii(String(e?.message ?? e)).slice(0, 2000), ev.id,
          ]);
        }
      }
      return events.length;
    } finally {
      this.dispatching = false;
    }
  }

  private async processEvent(ev: any) {
    const rules = await this.db.query<any>(
      `SELECT * FROM automation_rules WHERE enabled AND (trigger_event = ? OR trigger_event = '*') ORDER BY priority, key`,
      [ev.event_type],
    );
    if (!rules.length) return;
    // Conditions are evaluated against the state at event time, so one rule's actions
    // (e.g. AUTO-001 assigning an owner) cannot make a sibling rule (AUTO-001B) also fire.
    // The event payload carries the event-time values (e.g. lead.created -> owner_id), so overlay them on the
    // freshly loaded record: re-processing the same event later (after AUTO-001 assigned an owner) must
    // select the same rules, otherwise AUTO-001B would also fire and duplicate the first-contact task.
    const snapshot = await this.contextForEvent(ev);
    this.overlayEventTimeState(snapshot, ev);
    const passing = rules.filter((r) => this.evaluate(r.conditions, snapshot).pass);
    for (const rule of passing) {
      const ctx = await this.contextForEvent(ev);
      await this.runRule(rule, ctx, `${rule.id}:v${rule.version}:${ev.id}`, { eventId: ev.id, entityType: ev.entity_type, entityId: ev.entity_id }, true);
    }
  }

  // ======================================================== context
  async contextForEvent(ev: any): Promise<Ctx> {
    const ctx: Ctx = { event: { ...ev.payload, type: ev.event_type, id: ev.id }, settings: await this.settingsCtx() };
    const p = ev.payload ?? {};
    const leadId = p.lead_id ?? (ev.entity_type === 'lead' ? ev.entity_id : null);
    const dealId = p.deal_id ?? (ev.entity_type === 'deal' ? ev.entity_id : null);
    if (leadId) ctx.lead = await this.loadLead(leadId);
    if (dealId) ctx.deal = await this.loadDeal(dealId);
    if (p.task_id) ctx.task = await this.loadTask(p.task_id);
    if (p.proposal_id) ctx.proposal = await this.db.one('SELECT * FROM proposals WHERE id = ?', [p.proposal_id]);
    return ctx;
  }

  /** Apply payload values recorded at event time to the event's own entity (only fields the entity has). */
  private overlayEventTimeState(ctx: Ctx, ev: any) {
    const entity = ev.entity_type === 'lead' ? ctx.lead : ev.entity_type === 'deal' ? ctx.deal : null;
    if (!entity) return;
    for (const [k, v] of Object.entries(ev.payload ?? {})) {
      if (k !== 'id' && Object.prototype.hasOwnProperty.call(entity, k)) entity[k] = v;
    }
  }

  private async settingsCtx() {
    return { sla: await this.settings.get('sla'), ai: await this.settings.get('ai'), company: await this.settings.get('company') };
  }

  async loadLead(id: string) {
    const l = await this.db.one<any>(
      `SELECT l.*, s.slug AS source_slug, s.name AS source_name, u.full_name AS owner_name, sc.name AS service_name
         FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id LEFT JOIN users u ON u.id = l.owner_id
         LEFT JOIN service_categories sc ON sc.id = l.service_category_id WHERE l.id = ?`,
      [id],
    );
    if (!l) return null;
    const wh = await this.settings.workingHours();
    l.qualification_complete = await this.leads.qualificationComplete(l);
    l.age_minutes = Math.round((Date.now() - new Date(l.created_at).getTime()) / 60000);
    l.sla_overdue_minutes = l.sla_due_at && !l.first_response_at ? businessMinutesBetween(new Date(l.sla_due_at), new Date(), wh) : 0;
    l.is_active = ACTIVE_STATUSES.includes(l.lifecycle_status);
    return l;
  }
  async loadDeal(id: string) {
    return this.db.one<any>(
      `SELECT d.*, u.full_name AS owner_name, ds.name AS stage_name, o.company_name FROM deals d LEFT JOIN users u ON u.id = d.owner_id
         JOIN deal_stages ds ON ds.id = d.stage_id LEFT JOIN organizations o ON o.id = d.organization_id WHERE d.id = ?`,
      [id],
    );
  }
  async loadTask(id: string) {
    return this.db.one<any>('SELECT t.*, u.full_name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE t.id = ?', [id]);
  }

  // ======================================================== conditions
  evaluate(conditions: any[], ctx: any): { pass: boolean; trace: any[] } {
    const trace: any[] = [];
    let pass = true;
    for (const c of conditions ?? []) {
      const actual = getPath(ctx, c.field);
      const expected = typeof c.value === 'string' && c.value.includes('{{') ? render(c.value, ctx) : c.value;
      let ok: boolean;
      switch (c.op) {
        case 'eq': ok = actual === expected || String(actual) === String(expected); break;
        case 'neq': ok = !(actual === expected || String(actual) === String(expected)); break;
        case 'in': ok = Array.isArray(expected) && expected.map(String).includes(String(actual)); break;
        case 'not_in': ok = Array.isArray(expected) && !expected.map(String).includes(String(actual)); break;
        case 'is_empty': ok = actual === null || actual === undefined || actual === ''; break;
        case 'not_empty': ok = !(actual === null || actual === undefined || actual === ''); break;
        case 'gt': ok = Number(actual) > Number(expected); break;
        case 'gte': ok = Number(actual) >= Number(expected); break;
        case 'lt': ok = Number(actual) < Number(expected); break;
        case 'lte': ok = Number(actual) <= Number(expected); break;
        case 'contains': ok = String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase()); break;
        default: ok = false;
      }
      trace.push({ field: c.field, op: c.op, expected, actual: actual instanceof Date ? actual.toISOString() : actual, ok });
      if (!ok) pass = false;
    }
    return { pass, trace };
  }

  // ======================================================== run a rule
  private async runRule(
    rule: any,
    ctx: Ctx,
    idempotencyKey: string,
    meta: { eventId?: string | null; entityType?: string | null; entityId?: string | null },
    preEvaluated = false,
  ) {
    if (!preEvaluated && !this.evaluate(rule.conditions, ctx).pass) return null;
    const inserted = await this.db.query<any>(
      `INSERT INTO automation_runs (id, rule_id, rule_version, event_id, entity_type, entity_id, status, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [uuid(), rule.id, rule.version, meta.eventId ?? null, meta.entityType ?? null, meta.entityId ?? null, idempotencyKey],
    );
    if (!inserted.length) return null; // already ran (idempotent)
    const run = inserted[0];
    await this.executeRun(rule, run, ctx);
    return run.id;
  }

  private async executeRun(rule: any, run: any, ctx: Ctx) {
    try {
      const results = await this.executeActions(rule, ctx, run.idempotency_key, false);
      await this.db.query(`UPDATE automation_runs SET status = 'success', finished_at = now(), result = ?, error = NULL WHERE id = ?`, [JSON.stringify(results), run.id]);
    } catch (e: any) {
      const msg = maskPii(String(e?.response?.message ?? e?.message ?? e)).slice(0, 2000);
      const attempt = run.attempt ?? 1;
      const dead = attempt >= 5;
      await this.db.query(`UPDATE automation_runs SET status = ?, finished_at = now(), error = ? WHERE id = ?`, [dead ? 'dead' : 'failed', msg, run.id]);
      if (!dead) {
        // Exponential backoff retry; actions are idempotent so no duplicate tasks/notifications are created.
        await this.jobs.enqueue('automation.retry', { run_id: run.id }, { runAt: new Date(Date.now() + 30000 * 2 ** (attempt - 1)), idempotencyKey: `retry:${run.id}:${attempt}` });
      }
    }
  }

  async retryRun(runId: string, manual = false) {
    const run = await this.db.one<any>('SELECT * FROM automation_runs WHERE id = ?', [runId]);
    if (!run) throw notFound('Run');
    if (!manual && !['failed'].includes(run.status)) return;
    const rule = await this.db.one<any>('SELECT * FROM automation_rules WHERE id = ?', [run.rule_id]);
    if (!rule) return;
    if (!rule.enabled && !manual) return;
    let ctx: Ctx;
    if (run.event_id) {
      const ev = await this.db.one<any>('SELECT * FROM outbox_events WHERE id = ?', [run.event_id]);
      ctx = ev ? await this.contextForEvent(ev) : { settings: await this.settingsCtx() };
    } else ctx = await this.contextForEntity(run.entity_type, run.entity_id);
    await this.db.query(`UPDATE automation_runs SET status = 'running', attempt = attempt + 1, started_at = now() WHERE id = ?`, [runId]);
    await this.executeRun(rule, { ...run, attempt: run.attempt + 1 }, ctx);
    return this.db.one('SELECT * FROM automation_runs WHERE id = ?', [runId]);
  }

  async contextForEntity(type: string | null, id: string | null): Promise<Ctx> {
    const ctx: Ctx = { settings: await this.settingsCtx() };
    if (!type || !id) return ctx;
    if (type === 'lead') ctx.lead = await this.loadLead(id);
    if (type === 'deal') ctx.deal = await this.loadDeal(id);
    if (type === 'task') {
      ctx.task = await this.loadTask(id);
      if (ctx.task) this.decorateTask(ctx.task);
    }
    if (type === 'proposal') {
      ctx.proposal = await this.db.one<any>('SELECT * FROM proposals WHERE id = ?', [id]);
      if (ctx.proposal) {
        ctx.proposal.days_since_sent = Math.floor((Date.now() - new Date(ctx.proposal.sent_at).getTime()) / 86400000);
        ctx.deal = await this.loadDeal(ctx.proposal.deal_id);
      }
    }
    return ctx;
  }

  private decorateTask(t: any) {
    const tz = 'Asia/Kolkata';
    t.due_label = new Date(t.due_at) < new Date() ? 'Overdue' : 'Due today';
    t.due_at_local = t.due_at ? new Date(t.due_at).toLocaleString('en-IN', { timeZone: tz }) : '';
  }

  // ======================================================== actions
  private async resolveRecipients(to: string, ctx: Ctx): Promise<string[]> {
    switch (to) {
      case 'owner': return ctx.lead?.owner_id ? [ctx.lead.owner_id] : [];
      case 'owner_or_managers': return ctx.lead?.owner_id ? [ctx.lead.owner_id] : this.notifications.managersOf(null);
      case 'task_owner': return ctx.task?.owner_id ? [ctx.task.owner_id] : [];
      case 'deal_owner': return ctx.deal?.owner_id ? [ctx.deal.owner_id] : [];
      case 'managers': return this.notifications.managersOf(ctx.lead?.owner_id ?? ctx.deal?.owner_id ?? null);
      case 'managers_of_deal_owner': return this.notifications.managersOf(ctx.deal?.owner_id ?? null);
      case 'founders': return this.notifications.usersWithRole('founder');
      default:
        if (to.startsWith('user:')) return [to.slice(5)];
        if (to.startsWith('role:')) return this.notifications.usersWithRole(to.slice(5));
        return [];
    }
  }

  private linkFor(ctx: Ctx) {
    if (ctx.lead) return { link: `/leads/${ctx.lead.id}`, entity_type: 'lead', entity_id: ctx.lead.id };
    if (ctx.deal) return { link: `/deals/${ctx.deal.id}`, entity_type: 'deal', entity_id: ctx.deal.id };
    if (ctx.task) return { link: `/tasks`, entity_type: 'task', entity_id: ctx.task.id };
    return { link: null, entity_type: null, entity_id: null };
  }

  /** Execute (or, in dry-run, describe) the rule's actions. Every side effect has a stable idempotency key. */
  async executeActions(rule: any, ctx: Ctx, idem: string, dryRun: boolean): Promise<any[]> {
    const sys: AuthUser = { ...systemUser(), kind: 'automation' } as any;
    const out: any[] = [];
    let i = 0;
    for (const a of rule.actions ?? []) {
      const key = `${idem}:${i++}:${a.type}`;
      switch (a.type) {
        case 'assign_lead': {
          if (!ctx.lead) { out.push({ type: a.type, skipped: 'no lead' }); break; }
          const fresh = await this.db.one<any>('SELECT owner_id FROM leads WHERE id = ?', [ctx.lead.id]);
          if (fresh?.owner_id) { out.push({ type: a.type, skipped: 'already assigned' }); ctx.lead.owner_id = fresh.owner_id; break; }
          if (dryRun) { out.push({ type: a.type, would: 'assign using configured assignment rule' }); break; }
          const owner = await this.leads.pickOwner();
          if (!owner) { out.push({ type: a.type, skipped: 'no eligible owner (stays in unassigned queue)' }); break; }
          await this.leads.assign(sys, ctx.lead.id, owner, a.reason ?? `Automation ${rule.key}`, rule.id);
          ctx.lead = await this.loadLead(ctx.lead.id);
          out.push({ type: a.type, owner_id: owner });
          break;
        }
        case 'notify': {
          const recipients = await this.resolveRecipients(a.to, ctx);
          const title = render(a.title, ctx);
          const body = render(a.body ?? '', ctx);
          if (dryRun) { out.push({ type: a.type, would_notify: recipients, title, body }); break; }
          let sent = 0;
          for (const r of recipients) {
            if (await this.notifications.notify({ recipient_id: r, type: `automation:${rule.key}`, title, body, ...this.linkFor(ctx), idempotency_key: `${key}:${r}` })) sent++;
          }
          out.push({ type: a.type, recipients, sent });
          break;
        }
        case 'create_task': {
          const refType = a.reference === 'deal' || (!ctx.lead && ctx.deal) ? 'deal' : 'lead';
          const ref = refType === 'deal' ? ctx.deal : ctx.lead;
          if (!ref) { out.push({ type: a.type, skipped: 'no reference record' }); break; }
          const ownerId = a.owner === 'deal_owner' ? ctx.deal?.owner_id : a.owner === 'owner' ? ref.owner_id : a.owner?.startsWith?.('user:') ? a.owner.slice(5) : ref.owner_id;
          let due: Date;
          if (a.due_in_sla_minutes && ctx.lead?.sla_due_at) due = new Date(ctx.lead.sla_due_at);
          else due = new Date(Date.now() + (a.due_in_minutes ?? 60) * 60000);
          const subject = render(a.subject, ctx);
          if (dryRun) { out.push({ type: a.type, would_create: { subject, owner_id: ownerId, due_at: due, reference_type: refType, reference_id: ref.id } }); break; }
          const r = await this.activities.createTask(
            sys,
            { subject, task_type: a.task_type ?? 'follow_up', reference_type: refType, reference_id: ref.id, owner_id: ownerId ?? null, due_at: due, priority: a.priority ?? 'medium' },
            { idempotencyKey: key, source: 'automation' },
          );
          out.push({ type: a.type, task_id: r.task?.id, created: r.created });
          break;
        }
        case 'set_sla_clock': {
          if (!ctx.lead) break;
          if (dryRun) { out.push({ type: a.type, would: `first-response SLA ${ctx.settings.sla.first_response_minutes} business minutes` }); break; }
          const { addBusinessMinutes } = await import('../../common/util');
          const due = addBusinessMinutes(new Date(ctx.lead.created_at), ctx.settings.sla.first_response_minutes, await this.settings.workingHours());
          await this.db.query('UPDATE leads SET sla_due_at = ? WHERE id = ? AND first_response_at IS NULL', [due, ctx.lead.id]);
          out.push({ type: a.type, sla_due_at: due });
          break;
        }
        case 'update_field': {
          const target = UPDATABLE_FIELDS[a.field];
          if (!target) throw new Error(`Field ${a.field} is not approved for automation updates`);
          const ent = target.table === 'leads' ? ctx.lead : ctx.deal;
          if (!ent) break;
          const value = typeof a.value === 'string' ? render(a.value, ctx) : a.value;
          if (a.only_if_empty && ent[target.column]) { out.push({ type: a.type, skipped: 'field already set' }); break; }
          if (dryRun) { out.push({ type: a.type, would_set: { [a.field]: value } }); break; }
          await this.db.query(`UPDATE ${target.table} SET ${target.column} = ? WHERE id = ?`, [value, ent.id]);
          await this.events.audit(sys, target.table.slice(0, -1), ent.id, 'automation_update', { [target.column]: ent[target.column] }, { [target.column]: value }, rule.key);
          out.push({ type: a.type, field: a.field, value });
          break;
        }
        case 'create_handoff': {
          if (!ctx.deal) break;
          if (dryRun) { out.push({ type: a.type, would: 'create delivery handoff record' }); break; }
          const ins = await this.db.query(
            `INSERT INTO handoffs (id, deal_id, status, notes) VALUES (?, ?, 'pending', ?) ON CONFLICT (deal_id) DO NOTHING RETURNING id`,
            [uuid(), ctx.deal.id, ctx.deal.handover_notes ?? null],
          );
          out.push({ type: a.type, created: ins.length > 0 });
          break;
        }
        case 'call_integration': {
          if (dryRun) { out.push({ type: a.type, would: `queue ${a.kind} connector call` }); break; }
          const jobId = await this.jobs.enqueue(
            'integration.call',
            { kind: a.kind, deal_id: ctx.deal?.id ?? null, lead_id: ctx.lead?.id ?? null, rule: rule.key },
            { idempotencyKey: key },
          );
          out.push({ type: a.type, job_id: jobId });
          break;
        }
        case 'digest': {
          const digest = await this.buildDigest();
          const recipients = new Set<string>();
          for (const t of a.to ?? ['founders', 'managers']) (await this.resolveRecipients(t, ctx)).forEach((r) => recipients.add(r));
          if (dryRun) { out.push({ type: a.type, would_notify: [...recipients], digest }); break; }
          for (const r of recipients) {
            await this.notifications.notify({
              recipient_id: r, type: 'digest', title: `Daily sales digest - ${digest.date}`, body: digest.text, link: '/dashboard', idempotency_key: `${key}:${r}`,
            });
          }
          out.push({ type: a.type, recipients: [...recipients] });
          break;
        }
        case 'publish_ai_event': {
          if (!ctx.event) break;
          if (dryRun) { out.push({ type: a.type, would: 'publish minimal event to AI orchestration' }); break; }
          await this.jobs.enqueue('ai.event', { event_type: ctx.event.type, lead_id: ctx.lead?.id ?? null, deal_id: ctx.deal?.id ?? null }, { idempotencyKey: key });
          out.push({ type: a.type });
          break;
        }
        case 'validate_required':
          break; // evaluated synchronously by validate()
        default:
          throw new Error(`Action ${a.type} is not allowlisted`);
      }
    }
    return out;
  }

  /** Synchronous validation rules (e.g. AUTO-009). Returns field errors; empty when valid or rule disabled. */
  async validate(trigger: string, ctx: any): Promise<any[]> {
    const rules = await this.db.query<any>('SELECT * FROM automation_rules WHERE enabled AND trigger_event = ?', [trigger]);
    const errors: any[] = [];
    for (const r of rules) {
      if (!this.evaluate(r.conditions, ctx).pass) continue;
      for (const a of r.actions ?? []) {
        if (a.type !== 'validate_required') continue;
        const entity = ctx.deal ?? ctx.lead ?? {};
        const v = entity[a.field];
        if (v === null || v === undefined || String(v).trim() === '') errors.push({ field: a.field, message: a.message ?? `${a.field} is required`, rule: r.key });
      }
    }
    return errors;
  }

  // ======================================================== scheduled scans
  async selectorEntities(selector: any): Promise<Array<{ type: string; id: string }>> {
    const wh = await this.settings.workingHours();
    const sla = await this.settings.get('sla');
    const p = selector.params ?? {};
    switch (selector.name) {
      case 'unassigned_leads': {
        const mins = p.older_than_minutes ?? sla.unassigned_alert_minutes;
        const rows = await this.db.query<any>(
          `SELECT id FROM leads WHERE owner_id IS NULL AND merged_into_id IS NULL AND archived_at IS NULL AND lifecycle_status = ANY(?::text[])
             AND created_at < now() - (? || ' minutes')::interval ORDER BY created_at LIMIT 500`,
          [ACTIVE_STATUSES, String(mins)],
        );
        return rows.map((r) => ({ type: 'lead', id: r.id }));
      }
      case 'uncontacted_leads': {
        const min = p.min_overdue_setting ? sla[p.min_overdue_setting] : p.min_overdue_minutes ?? 0;
        const rows = await this.db.query<any>(
          `SELECT id, sla_due_at FROM leads WHERE first_response_at IS NULL AND sla_due_at < now() AND merged_into_id IS NULL AND archived_at IS NULL
             AND lifecycle_status = ANY(?::text[]) AND created_at > now() - interval '30 days' ORDER BY sla_due_at LIMIT 500`,
          [['new', 'attempting_contact']],
        );
        return rows.filter((r) => businessMinutesBetween(new Date(r.sla_due_at), new Date(), wh) >= min).map((r) => ({ type: 'lead', id: r.id }));
      }
      case 'tasks_due': {
        const today = localDate(new Date(), wh.timezone);
        const end = dateRangeUtc(today, today, wh.timezone).end;
        const rows = await this.db.query<any>(`SELECT id FROM tasks WHERE status = 'open' AND owner_id IS NOT NULL AND due_at < ? ORDER BY due_at LIMIT 1000`, [end]);
        return rows.map((r) => ({ type: 'task', id: r.id }));
      }
      case 'proposals_no_response': {
        const rows = await this.db.query<any>(
          `SELECT id FROM proposals WHERE status = 'sent' AND responded_at IS NULL AND COALESCE(follow_up_at, sent_at + (? || ' days')::interval) <= now() LIMIT 500`,
          [String(sla.proposal_followup_days)],
        );
        return rows.map((r) => ({ type: 'proposal', id: r.id }));
      }
      case 'deals_close_overdue': {
        const cutoff = addDays(localDate(new Date(), wh.timezone), -(sla.close_date_grace_days ?? 0));
        const rows = await this.db.query<any>(`SELECT id FROM deals WHERE outcome = 'open' AND archived_at IS NULL AND expected_close_at < ?::date LIMIT 500`, [cutoff]);
        return rows.map((r) => ({ type: 'deal', id: r.id }));
      }
      case 'nurture_review_due': {
        const rows = await this.db.query<any>(`SELECT id FROM leads WHERE lifecycle_status = 'nurture' AND nurture_review_at <= now() AND archived_at IS NULL LIMIT 500`);
        return rows.map((r) => ({ type: 'lead', id: r.id }));
      }
      default:
        throw new Error(`Unknown selector ${selector.name}`);
    }
  }

  private dedupeBucket(dedupe: string, tz: string) {
    const today = localDate(new Date(), tz);
    if (dedupe === 'daily') return today;
    if (dedupe === 'weekly') {
      const d = new Date(today + 'T00:00:00Z');
      const day = (d.getUTCDay() + 6) % 7;
      return 'w' + addDays(today, -day);
    }
    return 'once';
  }

  async runScans() {
    const rules = await this.db.query<any>(`SELECT * FROM automation_rules WHERE enabled AND trigger_event = 'schedule.scan' ORDER BY priority, key`);
    const wh = await this.settings.workingHours();
    let runs = 0;
    for (const rule of rules) {
      const entities = await this.selectorEntities(rule.selector ?? {});
      for (const e of entities) {
        const ctx = await this.contextForEntity(e.type, e.id);
        const bucket = this.dedupeBucket(rule.selector?.dedupe ?? 'once', wh.timezone);
        const r = await this.runRule(rule, ctx, `${rule.id}:${e.type}:${e.id}:${bucket}`, { entityType: e.type, entityId: e.id });
        if (r) runs++;
      }
    }
    return runs;
  }

  async runDaily(date?: string) {
    const wh = await this.settings.workingHours();
    const day = date ?? localDate(new Date(), wh.timezone);
    const dow = new Date(day + 'T12:00:00Z').getUTCDay();
    if (!wh.days.includes(dow) || wh.holidays.includes(day)) return 0; // every *working* day
    const rules = await this.db.query<any>(`SELECT * FROM automation_rules WHERE enabled AND trigger_event = 'schedule.daily'`);
    for (const rule of rules) await this.runRule(rule, { settings: await this.settingsCtx() }, `${rule.id}:daily:${day}`, {});
    return rules.length;
  }

  async buildDigest() {
    const wh = await this.settings.workingHours();
    const today = localDate(new Date(), wh.timezone);
    const yesterday = addDays(today, -1);
    const r = dateRangeUtc(yesterday, yesterday, wh.timezone);
    const one = async (sql: string, params: any[] = []) => (await this.db.one<any>(sql, params)) ?? {};
    const newLeads = await one(`SELECT count(*)::int AS c FROM leads WHERE created_at >= ? AND created_at < ? AND merged_into_id IS NULL`, [r.start, r.end]);
    const unassigned = await one(`SELECT count(*)::int AS c FROM leads WHERE owner_id IS NULL AND lifecycle_status = ANY(?::text[]) AND merged_into_id IS NULL AND archived_at IS NULL`, [ACTIVE_STATUSES]);
    const overdue = await one(`SELECT count(*)::int AS c FROM tasks WHERE status = 'open' AND due_at < now()`);
    const pipeline = await one(`SELECT count(*)::int AS c, COALESCE(sum(amount),0) AS amt, COALESCE(sum(COALESCE(amount,0)*probability/100.0),0) AS w FROM deals WHERE outcome = 'open' AND archived_at IS NULL`);
    const wins = await one(`SELECT count(*)::int AS c, COALESCE(sum(final_value),0) AS amt FROM deals WHERE outcome = 'won' AND closed_at >= ? AND closed_at < ?`, [r.start, r.end]);
    const fmt = (n: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(n);
    const text = [
      `New leads (${yesterday}): ${newLeads.c}`,
      `Unassigned active leads: ${unassigned.c}`,
      `Overdue tasks: ${overdue.c}`,
      `Open pipeline: ${pipeline.c} deals, INR ${fmt(pipeline.amt)} (weighted INR ${fmt(pipeline.w)})`,
      `Wins (${yesterday}): ${wins.c}, INR ${fmt(wins.amt)}`,
    ].join('\n');
    return { date: today, new_leads: newLeads.c, unassigned: unassigned.c, overdue_tasks: overdue.c, pipeline, wins, text };
  }

  // ======================================================== admin operations
  async dryRun(ruleId: string, body: any) {
    const rule = await this.db.one<any>('SELECT * FROM automation_rules WHERE id = ?', [ruleId]);
    if (!rule) throw notFound('Rule');
    const samples: any[] = [];
    if (rule.trigger_event === 'schedule.scan') {
      const ents = (await this.selectorEntities(rule.selector ?? {})).slice(0, 20);
      for (const e of ents) {
        const ctx = await this.contextForEntity(e.type, e.id);
        const ev = this.evaluate(rule.conditions, ctx);
        samples.push({ entity: e, conditions: ev.trace, would_run: ev.pass, actions: ev.pass ? await this.executeActions(rule, ctx, 'dry', true) : [] });
      }
      return { rule: rule.key, mode: 'scan', matched: samples.length, samples };
    }
    let ctx: Ctx;
    if (body?.entity_type && body?.entity_id) {
      ctx = await this.contextForEntity(body.entity_type, body.entity_id);
      ctx.event = { type: rule.trigger_event, ...(body.payload ?? {}) };
    } else if (rule.trigger_event === 'schedule.daily') {
      ctx = { settings: await this.settingsCtx() };
    } else {
      const ev = await this.db.one<any>(`SELECT * FROM outbox_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 1`, [rule.trigger_event]);
      if (!ev) throw badRequest('No sample event found. Provide entity_type and entity_id to test against a record.');
      ctx = await this.contextForEvent(ev);
    }
    const ev = this.evaluate(rule.conditions, ctx);
    return {
      rule: rule.key,
      mode: 'event',
      conditions: ev.trace,
      would_run: ev.pass,
      actions: ev.pass ? await this.executeActions(rule, ctx, 'dry', true) : [],
      context_preview: { lead: ctx.lead ? { id: ctx.lead.id, full_name: ctx.lead.full_name, owner_id: ctx.lead.owner_id, lifecycle_status: ctx.lead.lifecycle_status } : null, deal: ctx.deal ? { id: ctx.deal.id, title: ctx.deal.title } : null },
    };
  }

  validateRuleDefinition(def: any) {
    const errors: any[] = [];
    if (!Array.isArray(def.conditions)) errors.push({ field: 'conditions', message: 'Must be an array' });
    for (const [i, c] of (def.conditions ?? []).entries()) {
      if (!c.field || typeof c.field !== 'string') errors.push({ field: `conditions.${i}.field`, message: 'Required' });
      if (!CONDITION_OPS.includes(c.op)) errors.push({ field: `conditions.${i}.op`, message: `Must be one of ${CONDITION_OPS.join(', ')}` });
    }
    if (!Array.isArray(def.actions) || !def.actions.length) errors.push({ field: 'actions', message: 'At least one action is required' });
    for (const [i, a] of (def.actions ?? []).entries()) {
      if (!ACTION_TYPES.includes(a.type)) errors.push({ field: `actions.${i}.type`, message: `Not allowlisted. Allowed: ${ACTION_TYPES.join(', ')}` });
      if (a.type === 'notify' && !(NOTIFY_TARGETS.includes(a.to) || /^(user|role):/.test(a.to ?? ''))) errors.push({ field: `actions.${i}.to`, message: 'Unknown recipient' });
      if (a.type === 'notify' && !a.title) errors.push({ field: `actions.${i}.title`, message: 'Required' });
      if (a.type === 'create_task' && !a.subject) errors.push({ field: `actions.${i}.subject`, message: 'Required' });
      if (a.type === 'update_field' && !UPDATABLE_FIELDS[a.field]) errors.push({ field: `actions.${i}.field`, message: `Allowed: ${Object.keys(UPDATABLE_FIELDS).join(', ')}` });
      if (a.type === 'call_integration' && !['delivery', 'accounting', 'webhook_out'].includes(a.kind)) errors.push({ field: `actions.${i}.kind`, message: 'delivery | accounting | webhook_out' });
    }
    if (def.trigger_event === 'schedule.scan' && !SELECTORS.includes(def.selector?.name)) errors.push({ field: 'selector.name', message: `Allowed: ${SELECTORS.join(', ')}` });
    return errors;
  }
}
