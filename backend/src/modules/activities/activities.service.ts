import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, can, requirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, notFound, parse } from '../../common/http';
import { Where, loadScoped, scopeFilter } from '../../common/scope';
import { dateRangeUtc, localDate, uuid } from '../../common/util';
import { EVENTS, EventsService, actorKind } from '../../core/events.service';

export const SALES_ACTIVITY_TYPES = ['call', 'meeting', 'email', 'whatsapp', 'sms', 'note', 'task_completed'];
/** Activity types that count as a human first response when outbound. */
export const RESPONSE_TYPES = ['call', 'meeting', 'email', 'whatsapp', 'sms'];
const TASK_TO_ACTIVITY: Record<string, string> = { call: 'call', meeting: 'meeting', email: 'email', whatsapp: 'whatsapp' };

export const taskInput = z.object({
  subject: z.string().min(2).max(300),
  description: z.string().max(5000).nullable().optional(),
  task_type: z.enum(['follow_up', 'call', 'meeting', 'email', 'whatsapp', 'todo', 'review']).default('follow_up'),
  reference_type: z.enum(['lead', 'deal', 'organization', 'contact']).nullable().optional(),
  reference_id: z.string().uuid().nullable().optional(),
  owner_id: z.string().uuid().nullable().optional(),
  due_at: z.coerce.date().nullable().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
});

export const activityInput = z.object({
  activity_type: z.enum(['call', 'meeting', 'email', 'whatsapp', 'sms', 'note']),
  direction: z.enum(['inbound', 'outbound', 'internal']).optional(),
  subject: z.string().max(300).nullable().optional(),
  body: z.string().max(20000).nullable().optional(),
  outcome: z.string().max(120).nullable().optional(),
  duration_seconds: z.number().int().min(0).max(86400).nullable().optional(),
  occurred_at: z.coerce.date().optional(),
  reference_type: z.enum(['lead', 'deal', 'organization', 'contact']),
  reference_id: z.string().uuid(),
  next_action: z
    .object({ subject: z.string().min(2).max(300), due_at: z.coerce.date(), task_type: taskInput.shape.task_type.optional() })
    .nullable()
    .optional(),
});

@Injectable()
export class ActivitiesService {
  constructor(private db: Db, private events: EventsService) {}

  // ------------------------------------------------------------------ tasks
  taskFilter(user: AuthUser, q: any) {
    const w = new Where().merge(scopeFilter(user, 'task', 't'));
    const tz = user.timezone;
    const now = new Date();
    const todayStart = dateRangeUtc(localDate(now, tz), localDate(now, tz), tz);
    w.addIf(q.status, `t.status = ANY(?::text[])`, String(q.status ?? '').split(','));
    w.addIf(q.owner_id && q.owner_id !== 'me', 't.owner_id = ?', q.owner_id);
    w.addIf(q.owner_id === 'me', 't.owner_id = ?', user.id);
    w.addIf(q.reference_type, 't.reference_type = ?', q.reference_type);
    w.addIf(q.reference_id, 't.reference_id = ?', q.reference_id);
    w.addIf(q.task_type, 't.task_type = ANY(?::text[])', String(q.task_type ?? '').split(','));
    if (q.team_id) w.add('t.owner_id IN (SELECT user_id FROM team_memberships WHERE team_id = ? AND ended_at IS NULL)', q.team_id);
    const view = q.view;
    if (view === 'my') w.add(`t.owner_id = ? AND t.status = 'open'`, user.id);
    if (view === 'team') w.add(`t.status = 'open'`);
    if (view === 'due_today') w.add(`t.status = 'open' AND t.due_at >= ? AND t.due_at < ?`, todayStart.start, todayStart.end);
    if (view === 'overdue') w.add(`t.status = 'open' AND t.due_at < ?`, q.as_of ? new Date(q.as_of) : now);
    if (view === 'upcoming_meetings') w.add(`t.status = 'open' AND t.task_type = 'meeting' AND t.due_at >= ?`, now);
    if (view === 'unscheduled') w.add(`t.status = 'open' AND t.due_at IS NULL`);
    if (q.due_from || q.due_to) {
      const r = dateRangeUtc(q.due_from, q.due_to, tz);
      w.addIf(r.start, 't.due_at >= ?', r.start);
      w.addIf(r.end, 't.due_at < ?', r.end);
    }
    if (q.completed_from || q.completed_to) {
      const r = dateRangeUtc(q.completed_from, q.completed_to, tz);
      w.addIf(r.start, 't.completed_at >= ?', r.start);
      w.addIf(r.end, 't.completed_at < ?', r.end);
    }
    return w;
  }

  async listTasks(user: AuthUser, q: any, page: number, pageSize: number) {
    const w = this.taskFilter(user, q);
    const order = q.view === 'overdue' || q.view === 'due_today' || q.view === 'my' ? 't.due_at ASC NULLS LAST' : 't.due_at ASC NULLS LAST, t.created_at DESC';
    const items = await this.db.query(
      `SELECT t.*, u.full_name AS owner_name,
         CASE t.reference_type
           WHEN 'lead' THEN (SELECT full_name || COALESCE(' - ' || company_name, '') FROM leads WHERE id = t.reference_id)
           WHEN 'deal' THEN (SELECT title FROM deals WHERE id = t.reference_id)
           WHEN 'organization' THEN (SELECT company_name FROM organizations WHERE id = t.reference_id)
           WHEN 'contact' THEN (SELECT full_name FROM contacts WHERE id = t.reference_id)
         END AS reference_label,
         (t.status = 'open' AND t.due_at < now()) AS is_overdue
       FROM tasks t LEFT JOIN users u ON u.id = t.owner_id
       WHERE ${w.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [...w.params, pageSize, (page - 1) * pageSize],
    );
    const total = await this.db.one<any>(`SELECT count(*)::int AS c FROM tasks t WHERE ${w.sql}`, w.params);
    return { items, page, page_size: pageSize, total: total.c };
  }

  async countTasks(user: AuthUser, q: any) {
    const w = this.taskFilter(user, q);
    return (await this.db.one<any>(`SELECT count(*)::int AS c FROM tasks t WHERE ${w.sql}`, w.params)).c as number;
  }

  private async assertReferenceVisible(user: AuthUser, refType?: string | null, refId?: string | null) {
    if (!refType || !refId) return null;
    if (user.via === 'system') {
      const t = { lead: 'leads', deal: 'deals', organization: 'organizations', contact: 'contacts' }[refType];
      const r = await this.db.one(`SELECT * FROM ${t} WHERE id = ?`, [refId]);
      if (!r) throw notFound(refType);
      return r;
    }
    return loadScoped(this.db, user, refType as any, refId);
  }

  async createTask(
    user: AuthUser,
    input: z.infer<typeof taskInput>,
    opts: { idempotencyKey?: string; source?: string } = {},
  ): Promise<{ task: any; created: boolean }> {
    if (user.via !== 'system') requirePerm(user, P.TASK_WRITE);
    const ref: any = await this.assertReferenceVisible(user, input.reference_type, input.reference_id);
    const ownerId = input.owner_id ?? ref?.owner_id ?? (user.via === 'system' ? null : user.id);
    return this.db.tx(async () => {
      const id = uuid();
      const rows = await this.db.query(
        `INSERT INTO tasks (id, subject, description, task_type, reference_type, reference_id, owner_id, due_at, priority, idempotency_key, source, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
        [
          id, input.subject, input.description ?? null, input.task_type, input.reference_type ?? null, input.reference_id ?? null,
          ownerId, input.due_at ?? null, input.priority, opts.idempotencyKey ?? null, opts.source ?? 'user', user.via === 'system' ? null : user.id,
        ],
      );
      if (!rows.length) {
        const existing = await this.db.one('SELECT * FROM tasks WHERE idempotency_key = ?', [opts.idempotencyKey]);
        return { task: existing, created: false };
      }
      await this.refreshNextAction(input.reference_type, input.reference_id);
      await this.events.emit(EVENTS.TASK_CREATED, 'task', id, { task_id: id, reference_type: input.reference_type, reference_id: input.reference_id, owner_id: ownerId }, user);
      return { task: rows[0], created: true };
    });
  }

  async updateTask(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.TASK_WRITE);
    const b = parse(
      z.object({
        subject: z.string().min(2).max(300).optional(),
        description: z.string().max(5000).nullable().optional(),
        due_at: z.coerce.date().nullable().optional(),
        owner_id: z.string().uuid().optional(),
        priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
        status: z.enum(['open', 'cancelled']).optional(),
      }),
      body,
    );
    const before = await loadScoped<any>(this.db, user, 'task', id);
    if (before.status === 'done') throw badRequest('Completed tasks cannot be edited');
    await this.db.tx(async () => {
      await this.db.query(
        `UPDATE tasks SET subject = COALESCE(?, subject), description = CASE WHEN ? THEN ? ELSE description END,
           due_at = CASE WHEN ? THEN ? ELSE due_at END, owner_id = COALESCE(?, owner_id), priority = COALESCE(?, priority),
           status = COALESCE(?, status), updated_at = now() WHERE id = ?`,
        [b.subject, b.description !== undefined, b.description ?? null, b.due_at !== undefined, b.due_at ?? null, b.owner_id, b.priority, b.status, id],
      );
      await this.refreshNextAction(before.reference_type, before.reference_id);
      await this.events.audit(user, 'task', id, 'updated', before, b);
    });
    return this.db.one('SELECT * FROM tasks WHERE id = ?', [id]);
  }

  /** Complete a task with a structured outcome and optionally create the next action in the same flow. */
  async completeTask(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.TASK_WRITE);
    const b = parse(
      z.object({
        outcome: z.string().min(1).max(120),
        notes: z.string().max(10000).nullable().optional(),
        duration_seconds: z.number().int().min(0).max(86400).nullable().optional(),
        next_action: z
          .object({ subject: z.string().min(2).max(300), due_at: z.coerce.date(), task_type: taskInput.shape.task_type.optional() })
          .nullable()
          .optional(),
      }),
      body,
    );
    const task = await loadScoped<any>(this.db, user, 'task', id);
    if (task.status !== 'open') throw badRequest('Task is not open');
    return this.db.tx(async () => {
      const locked = await this.db.one<any>('SELECT status FROM tasks WHERE id = ? FOR UPDATE', [id]);
      if (locked?.status !== 'open') throw badRequest('Task is not open');
      await this.db.query(
        `UPDATE tasks SET status = 'done', outcome = ?, outcome_notes = ?, completed_at = now(), completed_by = ?, updated_at = now() WHERE id = ?`,
        [b.outcome, b.notes ?? null, user.id, id],
      );
      if (task.reference_type && task.reference_id) {
        const actType = TASK_TO_ACTIVITY[task.task_type] ?? 'task_completed';
        await this.insertActivity(user, {
          activity_type: actType,
          direction: RESPONSE_TYPES.includes(actType) ? 'outbound' : 'internal',
          subject: task.subject,
          body: b.notes ?? null,
          outcome: b.outcome,
          duration_seconds: b.duration_seconds ?? null,
          reference_type: task.reference_type,
          reference_id: task.reference_id,
          task_id: id,
        });
      }
      let next: any = null;
      if (b.next_action) {
        next = (
          await this.createTask(user, {
            subject: b.next_action.subject,
            due_at: b.next_action.due_at,
            task_type: b.next_action.task_type ?? 'follow_up',
            reference_type: task.reference_type,
            reference_id: task.reference_id,
            owner_id: task.owner_id,
            priority: 'medium',
          })
        ).task;
      }
      await this.refreshNextAction(task.reference_type, task.reference_id);
      await this.events.emit(EVENTS.TASK_COMPLETED, 'task', id, { task_id: id, outcome: b.outcome, reference_type: task.reference_type, reference_id: task.reference_id }, user);
      return { task: await this.db.one('SELECT * FROM tasks WHERE id = ?', [id]), next_task: next };
    });
  }

  // ------------------------------------------------------------------ activities
  /** Log a sales activity (call, meeting, email, note...). Updates last-activity and first-response timestamps. */
  async logActivity(user: AuthUser, body: any) {
    if (user.via !== 'system') requirePerm(user, P.TASK_WRITE);
    const b = parse(activityInput, body);
    await this.assertReferenceVisible(user, b.reference_type, b.reference_id);
    return this.db.tx(async () => {
      const act = await this.insertActivity(user, {
        ...b,
        direction: b.direction ?? (b.activity_type === 'note' ? 'internal' : 'outbound'),
      });
      let next: any = null;
      if (b.next_action) {
        next = (
          await this.createTask(user, {
            subject: b.next_action.subject,
            due_at: b.next_action.due_at,
            task_type: b.next_action.task_type ?? 'follow_up',
            reference_type: b.reference_type,
            reference_id: b.reference_id,
            priority: 'medium',
          })
        ).task;
      }
      return { activity: act, next_task: next };
    });
  }

  /** Low-level insert used by services, integrations and automation. */
  async insertActivity(
    actor: AuthUser | null,
    a: {
      activity_type: string;
      direction?: string | null;
      subject?: string | null;
      body?: string | null;
      outcome?: string | null;
      duration_seconds?: number | null;
      occurred_at?: Date;
      reference_type: string;
      reference_id: string;
      task_id?: string | null;
      provider?: string | null;
      provider_message_id?: string | null;
      meta?: any;
    },
  ) {
    const kind = actorKind(actor);
    const isSales = SALES_ACTIVITY_TYPES.includes(a.activity_type) && kind === 'user';
    const id = uuid();
    const occurred = a.occurred_at ?? new Date();
    const rows = await this.db.query(
      `INSERT INTO activities (id, activity_type, is_sales_activity, direction, subject, body, outcome, duration_seconds, occurred_at,
         actor_id, actor_kind, reference_type, reference_id, task_id, provider, provider_message_id, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, provider_message_id) WHERE provider_message_id IS NOT NULL DO NOTHING RETURNING *`,
      [
        id, a.activity_type, isSales, a.direction ?? null, a.subject ?? null, a.body ?? null, a.outcome ?? null, a.duration_seconds ?? null, occurred,
        actor && actor.via !== 'system' ? actor.id : null, kind, a.reference_type, a.reference_id, a.task_id ?? null,
        a.provider ?? null, a.provider_message_id ?? null, a.meta ?? {},
      ],
    );
    if (!rows.length) return null; // duplicate provider event
    if (isSales || (kind === 'integration' && SALES_ACTIVITY_TYPES.includes(a.activity_type))) {
      const isHumanResponse = kind === 'user' && a.direction === 'outbound' && RESPONSE_TYPES.includes(a.activity_type);
      if (a.reference_type === 'lead') {
        await this.db.query(
          `UPDATE leads SET last_activity_at = GREATEST(COALESCE(last_activity_at, ?), ?),
             first_response_at = CASE WHEN first_response_at IS NULL AND ? THEN ? ELSE first_response_at END,
             lifecycle_status = CASE WHEN lifecycle_status = 'new' AND ? THEN 'attempting_contact' ELSE lifecycle_status END
           WHERE id = ?`,
          [occurred, occurred, isHumanResponse, occurred, isHumanResponse, a.reference_id],
        );
      } else if (a.reference_type === 'deal') {
        await this.db.query('UPDATE deals SET last_activity_at = GREATEST(COALESCE(last_activity_at, ?), ?) WHERE id = ?', [occurred, occurred, a.reference_id]);
        // A response logged on a converted deal also counts for its originating lead's SLA.
        if (isHumanResponse) {
          await this.db.query(
            `UPDATE leads SET first_response_at = COALESCE(first_response_at, ?) WHERE id = (SELECT lead_id FROM deals WHERE id = ?)`,
            [occurred, a.reference_id],
          );
        }
      }
      await this.events.emit(
        EVENTS.ACTIVITY_LOGGED,
        'activity',
        id,
        { activity_id: id, activity_type: a.activity_type, reference_type: a.reference_type, reference_id: a.reference_id, direction: a.direction },
        actor,
      );
    }
    return rows[0];
  }

  /** Chronological timeline: direct activities plus activities linked through controlled relations. */
  async timeline(user: AuthUser, refType: 'lead' | 'deal' | 'organization' | 'contact', refId: string) {
    await loadScoped(this.db, user, refType, refId);
    const extraRefs: Array<[string, string]> = [];
    if (refType === 'organization') {
      for (const d of await this.db.query<any>('SELECT id FROM deals WHERE organization_id = ?', [refId])) extraRefs.push(['deal', d.id]);
    }
    const params: any[] = [refType, refId, refType, refId];
    let extra = '';
    for (const [t, i] of extraRefs) {
      extra += ` OR (a.reference_type = ? AND a.reference_id = ?)`;
      params.push(t, i);
    }
    const activities = await this.db.query(
      `SELECT a.*, u.full_name AS actor_name FROM activities a LEFT JOIN users u ON u.id = a.actor_id
        WHERE (a.reference_type = ? AND a.reference_id = ?)
           OR a.id IN (SELECT activity_id FROM activity_links WHERE reference_type = ? AND reference_id = ?)${extra}
        ORDER BY a.occurred_at DESC, a.created_at DESC LIMIT 500`,
      params,
    );
    const tasks = await this.db.query(
      `SELECT t.*, u.full_name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id
        WHERE t.reference_type = ? AND t.reference_id = ? ORDER BY t.status = 'open' DESC, t.due_at ASC NULLS LAST`,
      [refType, refId],
    );
    return { activities, tasks };
  }

  /** Denormalise the earliest open task as the record's next action. */
  async refreshNextAction(refType?: string | null, refId?: string | null) {
    if (!refType || !refId || !['lead', 'deal'].includes(refType)) return;
    const table = refType === 'lead' ? 'leads' : 'deals';
    await this.db.query(
      `UPDATE ${table} r SET next_action = t.subject, next_action_at = t.due_at
         FROM (SELECT (SELECT subject FROM tasks WHERE reference_type = ? AND reference_id = ? AND status = 'open' ORDER BY due_at ASC NULLS LAST, created_at LIMIT 1) AS subject,
                      (SELECT due_at FROM tasks WHERE reference_type = ? AND reference_id = ? AND status = 'open' ORDER BY due_at ASC NULLS LAST, created_at LIMIT 1) AS due_at) t
        WHERE r.id = ?`,
      [refType, refId, refType, refId, refId],
    );
  }

  canSeeActivity(user: AuthUser) {
    return can(user, P.TASK_READ);
  }
}
