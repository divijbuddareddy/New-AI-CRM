import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { notFound, pageParams, parse, unprocessable } from '../../common/http';
import { uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { JobsService } from '../../core/jobs.service';
import { ACTION_TYPES, AutomationService, CONDITION_OPS, NOTIFY_TARGETS, SELECTORS } from './automation.service';

const ruleSchema = z.object({
  key: z.string().regex(/^[A-Z0-9-]{3,30}$/).optional(),
  name: z.string().min(3).max(120),
  description: z.string().max(1000).nullable().optional(),
  trigger_event: z.string().min(1).max(60),
  selector: z.object({ name: z.string(), params: z.record(z.any()).default({}), dedupe: z.enum(['once', 'daily', 'weekly']).default('once') }).nullable().optional(),
  conditions: z.array(z.object({ field: z.string(), op: z.string(), value: z.any().optional() })).default([]),
  actions: z.array(z.record(z.any())).min(1),
  enabled: z.boolean().default(false),
  priority: z.number().int().min(0).max(1000).default(100),
  release: z.string().max(10).nullable().optional(),
});

@ApiTags('automations')
@Controller('automations')
export class AutomationController {
  constructor(private db: Db, private automation: AutomationService, private jobs: JobsService, private events: EventsService) {}

  @Get('meta')
  @RequirePerm(P.AUTOMATION_MANAGE)
  meta() {
    return {
      action_types: ACTION_TYPES,
      condition_ops: CONDITION_OPS,
      selectors: SELECTORS,
      notify_targets: NOTIFY_TARGETS,
      events: [
        'lead.created', 'lead.updated', 'lead.assigned', 'lead.status_changed', 'lead.converted', 'lead.merged', 'deal.created', 'deal.updated',
        'deal.stage_changed', 'deal.won', 'deal.lost', 'deal.reopened', 'task.created', 'task.completed', 'activity.logged', 'proposal.sent',
        'proposal.status_changed', 'revenue.synced', 'schedule.scan', 'schedule.daily', 'validate.deal_lost', '*',
      ],
    };
  }

  @Get()
  @RequirePerm(P.AUTOMATION_MANAGE)
  async list() {
    return this.db.query(
      `SELECT r.*, u.full_name AS owner_name,
         (SELECT count(*)::int FROM automation_runs x WHERE x.rule_id = r.id AND x.started_at > now() - interval '7 days') AS runs_7d,
         (SELECT count(*)::int FROM automation_runs x WHERE x.rule_id = r.id AND x.status IN ('failed','dead') AND x.started_at > now() - interval '7 days') AS failures_7d,
         (SELECT max(started_at) FROM automation_runs x WHERE x.rule_id = r.id) AS last_run_at
       FROM automation_rules r LEFT JOIN users u ON u.id = r.owner_id ORDER BY r.key`,
    );
  }

  @Get('runs')
  @RequirePerm(P.AUTOMATION_MANAGE)
  async runs(@Query() q: any) {
    const { page, pageSize, offset } = pageParams(q, 200);
    const conds: string[] = [];
    const params: any[] = [];
    if (q.rule_id) conds.push('x.rule_id = ?') && params.push(q.rule_id);
    if (q.status) conds.push('x.status = ANY(?::text[])') && params.push(String(q.status).split(','));
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const items = await this.db.query(
      `SELECT x.*, r.key AS rule_key, r.name AS rule_name FROM automation_runs x JOIN automation_rules r ON r.id = x.rule_id ${where}
        ORDER BY x.started_at DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset],
    );
    const total = await this.db.one<any>(`SELECT count(*)::int AS c FROM automation_runs x ${where}`, params);
    return { items, page, page_size: pageSize, total: total.c };
  }

  @Post('runs/:id/replay')
  @HttpCode(200)
  @RequirePerm(P.AUTOMATION_MANAGE)
  async replay(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const r = await this.automation.retryRun(id, true);
    await this.events.audit(u, 'automation_run', id, 'manual_replay');
    return r;
  }

  @Get('jobs')
  @RequirePerm(P.AUTOMATION_MANAGE)
  async jobsList(@Query() q: any) {
    const status = q.status ? String(q.status).split(',') : ['queued', 'running', 'failed', 'dead'];
    return this.db.query(`SELECT id, name, status, attempts, max_attempts, run_at, last_error, created_at, finished_at FROM jobs WHERE status = ANY(?::text[]) ORDER BY created_at DESC LIMIT 200`, [status]);
  }

  @Post('jobs/:id/replay')
  @HttpCode(200)
  @RequirePerm(P.AUTOMATION_MANAGE)
  async replayJob(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.jobs.replay(id);
    await this.events.audit(u, 'job', id, 'manual_replay');
    return { ok: true };
  }

  @Get('outbox')
  @RequirePerm(P.AUTOMATION_MANAGE)
  async outbox(@Query() q: any) {
    const status = q.status ? String(q.status).split(',') : ['pending', 'failed'];
    return this.db.query(`SELECT id, event_type, entity_type, entity_id, status, retry_count, last_error, created_at, processed_at FROM outbox_events WHERE status = ANY(?::text[]) ORDER BY created_at DESC LIMIT 200`, [status]);
  }

  @Post('outbox/:id/replay')
  @HttpCode(200)
  @RequirePerm(P.AUTOMATION_MANAGE)
  async replayEvent(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query(`UPDATE outbox_events SET status = 'pending', retry_count = 0 WHERE id = ? AND status = 'failed'`, [id]);
    await this.events.audit(u, 'outbox_event', id, 'manual_replay');
    return { ok: true };
  }

  @Post('scan-now')
  @HttpCode(200)
  @RequirePerm(P.AUTOMATION_MANAGE)
  async scanNow() {
    return { runs_started: await this.automation.runScans() };
  }

  @Get(':id')
  @RequirePerm(P.AUTOMATION_MANAGE)
  async get(@Param('id') id: string) {
    const rule = await this.db.one<any>('SELECT * FROM automation_rules WHERE id = ?', [id]);
    if (!rule) throw notFound('Rule');
    const versions = await this.db.query('SELECT v.*, u.full_name AS changed_by_name FROM automation_versions v LEFT JOIN users u ON u.id = v.changed_by WHERE rule_id = ? ORDER BY version DESC', [id]);
    return { ...rule, versions };
  }

  @Post()
  @RequirePerm(P.AUTOMATION_MANAGE)
  async create(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(ruleSchema, body);
    const errors = this.automation.validateRuleDefinition(b);
    if (errors.length) throw unprocessable('Invalid rule definition', errors);
    const id = uuid();
    const key = b.key ?? `CUSTOM-${String(Date.now()).slice(-6)}`;
    await this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO automation_rules (id, key, name, description, trigger_event, selector, conditions, actions, enabled, priority, release, owner_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, key, b.name, b.description ?? null, b.trigger_event, b.selector ? JSON.stringify(b.selector) : null, JSON.stringify(b.conditions), JSON.stringify(b.actions), b.enabled, b.priority, b.release ?? null, u.id],
      );
      await this.db.query('INSERT INTO automation_versions (id, rule_id, version, snapshot, changed_by) VALUES (?, ?, 1, ?, ?)', [uuid(), id, JSON.stringify(b), u.id]);
      await this.events.audit(u, 'automation_rule', id, 'created', null, b);
    });
    return this.get(id);
  }

  /** Every definition change creates a new version; enable/disable alone does not. */
  @Patch(':id')
  @RequirePerm(P.AUTOMATION_MANAGE)
  async update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const before = await this.db.one<any>('SELECT * FROM automation_rules WHERE id = ?', [id]);
    if (!before) throw notFound('Rule');
    const b = parse(ruleSchema.partial(), body);
    const merged = { ...before, ...b };
    const errors = this.automation.validateRuleDefinition(merged);
    if (errors.length) throw unprocessable('Invalid rule definition', errors);
    const definitionChanged = ['name', 'description', 'trigger_event', 'selector', 'conditions', 'actions', 'priority'].some(
      (k) => k in b && JSON.stringify((b as any)[k]) !== JSON.stringify(before[k]),
    );
    await this.db.tx(async () => {
      const version = definitionChanged ? before.version + 1 : before.version;
      await this.db.query(
        `UPDATE automation_rules SET name = ?, description = ?, trigger_event = ?, selector = ?, conditions = ?, actions = ?, enabled = ?, priority = ?,
           version = ?, updated_at = now() WHERE id = ?`,
        [
          merged.name, merged.description, merged.trigger_event, merged.selector ? JSON.stringify(merged.selector) : null,
          JSON.stringify(merged.conditions), JSON.stringify(merged.actions), merged.enabled, merged.priority, version, id,
        ],
      );
      if (definitionChanged) {
        await this.db.query('INSERT INTO automation_versions (id, rule_id, version, snapshot, changed_by) VALUES (?, ?, ?, ?, ?)', [
          uuid(), id, version, JSON.stringify({ ...merged, version }), u.id,
        ]);
      }
      await this.events.audit(u, 'automation_rule', id, 'enabled' in b && Object.keys(b).length === 1 ? (b.enabled ? 'enabled' : 'disabled') : 'updated', before, b);
    });
    return this.get(id);
  }

  @Post(':id/dry-run')
  @HttpCode(200)
  @RequirePerm(P.AUTOMATION_MANAGE)
  dryRun(@Param('id') id: string, @Body() body: any) {
    return this.automation.dryRun(id, body);
  }
}
