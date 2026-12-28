import { Body, Controller, Get, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm, can } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, forbidden, notFound, parse } from '../../common/http';
import { slugify, uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { SETTING_DEFAULTS, SettingsService } from '../../core/settings.service';

export const STAGE_REQUIREMENTS = ['meeting_logged', 'needs_summary', 'scope_summary', 'amount', 'expected_close_at', 'proposal_sent', 'decision_process', 'primary_contact'];
const LOOKUP_KINDS = ['disqualification_reason', 'nurture_reason', 'loss_reason', 'task_outcome', 'win_evidence'];

const TAXONOMIES: Record<string, { table: string; fields: z.ZodRawShape }> = {
  'service-categories': {
    table: 'service_categories',
    fields: {
      name: z.string().min(2).max(80),
      active: z.boolean().optional(),
      qualification_schema: z.array(z.object({ key: z.string().regex(/^[a-z_]+$/), label: z.string(), required: z.boolean() })).optional(),
      proposal_template: z.string().max(10000).nullable().optional(),
      reporting_group: z.string().max(80).nullable().optional(),
      sort: z.number().int().optional(),
    },
  },
  'lead-sources': {
    table: 'lead_sources',
    fields: { name: z.string().min(2).max(80), medium: z.string().max(40).nullable().optional(), active: z.boolean().optional(), sort: z.number().int().optional() },
  },
  campaigns: {
    table: 'campaigns',
    fields: {
      name: z.string().min(2).max(120),
      source_id: z.string().uuid().nullable().optional(),
      starts_on: z.string().nullable().optional(),
      ends_on: z.string().nullable().optional(),
      active: z.boolean().optional(),
    },
  },
  tags: { table: 'tags', fields: { name: z.string().min(1).max(40), color: z.string().max(20).nullable().optional() } },
};

@ApiTags('config')
@Controller('config')
export class ConfigController {
  constructor(private db: Db, private settings: SettingsService, private events: EventsService) {}

  /** All reference data needed by the UI, in one call. */
  @Get('bootstrap')
  async bootstrap(@CurrentUser() u: AuthUser) {
    const [services, sources, campaigns, tags, lookups, pipelines, stages, templates] = await Promise.all([
      this.db.query('SELECT * FROM service_categories ORDER BY sort, name'),
      this.db.query('SELECT * FROM lead_sources ORDER BY sort, name'),
      this.db.query('SELECT * FROM campaigns ORDER BY name'),
      this.db.query('SELECT * FROM tags ORDER BY name'),
      this.db.query('SELECT * FROM lookup_values ORDER BY kind, sort, name'),
      this.db.query('SELECT * FROM pipelines ORDER BY is_default DESC, name'),
      this.db.query('SELECT * FROM deal_stages ORDER BY pipeline_id, sort'),
      this.db.query('SELECT id, channel, name, subject, body, approved FROM message_templates ORDER BY channel, name'),
    ]);
    const lookupMap: Record<string, any[]> = {};
    for (const k of LOOKUP_KINDS) lookupMap[k] = lookups.filter((l: any) => l.kind === k);
    return {
      service_categories: services,
      lead_sources: sources,
      campaigns,
      tags,
      lookups: lookupMap,
      pipelines,
      deal_stages: stages,
      message_templates: templates,
      stage_requirements: STAGE_REQUIREMENTS,
      company: await this.settings.get('company'),
      working_hours: await this.settings.get('working_hours'),
      sla: await this.settings.get('sla'),
      qualification_required_fields: await this.settings.get('qualification_required_fields'),
      win_policy: await this.settings.get('win_policy'),
      ai: can(u, P.AI_USE) ? pickAi(await this.settings.get('ai')) : { enabled: false },
    };
  }

  @Post('taxonomy/:kind')
  @RequirePerm(P.CONFIG_MANAGE)
  async createTaxonomy(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Body() body: any) {
    const t = TAXONOMIES[kind];
    if (!t) throw notFound('Taxonomy');
    const b: any = parse(z.object(t.fields), body);
    const id = uuid();
    const slug = slugify(body.slug ?? b.name);
    const cols = ['id', 'slug', ...Object.keys(b)];
    const vals = [id, slug, ...Object.values(b).map((v) => (Array.isArray(v) ? JSON.stringify(v) : v))];
    await this.db.tx(async () => {
      await this.db.query(`INSERT INTO ${t.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
      await this.events.audit(u, t.table, id, 'created', null, b);
    });
    return this.db.one(`SELECT * FROM ${t.table} WHERE id = ?`, [id]);
  }

  @Patch('taxonomy/:kind/:id')
  @RequirePerm(P.CONFIG_MANAGE)
  async updateTaxonomy(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Param('id') id: string, @Body() body: any) {
    const t = TAXONOMIES[kind];
    if (!t) throw notFound('Taxonomy');
    const b: any = parse(z.object(t.fields).partial(), body);
    const before = await this.db.one(`SELECT * FROM ${t.table} WHERE id = ?`, [id]);
    if (!before) throw notFound();
    const keys = Object.keys(b);
    if (!keys.length) return before;
    await this.db.tx(async () => {
      await this.db.query(`UPDATE ${t.table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [
        ...keys.map((k) => (Array.isArray(b[k]) ? JSON.stringify(b[k]) : b[k])),
        id,
      ]);
      await this.events.audit(u, t.table, id, 'updated', before, b);
    });
    return this.db.one(`SELECT * FROM ${t.table} WHERE id = ?`, [id]);
  }

  @Post('lookups/:kind')
  @RequirePerm(P.CONFIG_MANAGE)
  async createLookup(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Body() body: any) {
    if (!LOOKUP_KINDS.includes(kind)) throw notFound('Lookup kind');
    const b = parse(z.object({ name: z.string().min(1).max(120), sort: z.number().int().optional() }), body);
    const id = uuid();
    await this.db.query('INSERT INTO lookup_values (id, kind, slug, name, sort) VALUES (?, ?, ?, ?, ?)', [id, kind, slugify(b.name), b.name, b.sort ?? 100]);
    await this.events.audit(u, 'lookup_value', id, 'created', null, { kind, ...b });
    return this.db.one('SELECT * FROM lookup_values WHERE id = ?', [id]);
  }

  @Patch('lookups/:kind/:id')
  @RequirePerm(P.CONFIG_MANAGE)
  async updateLookup(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(z.object({ name: z.string().min(1).max(120).optional(), active: z.boolean().optional(), sort: z.number().int().optional() }), body);
    await this.db.query('UPDATE lookup_values SET name = COALESCE(?, name), active = COALESCE(?, active), sort = COALESCE(?, sort) WHERE id = ?', [b.name, b.active, b.sort, id]);
    await this.events.audit(u, 'lookup_value', id, 'updated', null, b);
    return this.db.one('SELECT * FROM lookup_values WHERE id = ?', [id]);
  }

  // ---------------- Deal stages & probabilities ----------------
  @Post('stages')
  @RequirePerm(P.CONFIG_MANAGE)
  async createStage(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(
      z.object({
        pipeline_id: z.string().uuid(),
        name: z.string().min(2).max(80),
        sort: z.number().int(),
        probability: z.number().min(0).max(100),
        entry_requirements: z.array(z.enum(STAGE_REQUIREMENTS as [string, ...string[]])).default([]),
      }),
      body,
    );
    const id = uuid();
    await this.db.query(
      'INSERT INTO deal_stages (id, pipeline_id, slug, name, sort, probability, entry_requirements) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, b.pipeline_id, slugify(b.name), b.name, b.sort, b.probability, JSON.stringify(b.entry_requirements)],
    );
    await this.events.audit(u, 'deal_stage', id, 'created', null, b);
    return this.db.one('SELECT * FROM deal_stages WHERE id = ?', [id]);
  }

  @Patch('stages/:id')
  @RequirePerm(P.CONFIG_MANAGE)
  async updateStage(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(
      z.object({
        name: z.string().min(2).max(80).optional(),
        sort: z.number().int().optional(),
        probability: z.number().min(0).max(100).optional(),
        active: z.boolean().optional(),
        entry_requirements: z.array(z.enum(STAGE_REQUIREMENTS as [string, ...string[]])).optional(),
      }),
      body,
    );
    const before = await this.db.one<any>('SELECT * FROM deal_stages WHERE id = ?', [id]);
    if (!before) throw notFound('Stage');
    if ((before.is_won || before.is_lost) && (b.probability !== undefined || b.active === false)) throw badRequest('Won/Lost stage probability and status are fixed');
    await this.db.tx(async () => {
      await this.db.query(
        `UPDATE deal_stages SET name = COALESCE(?, name), sort = COALESCE(?, sort), probability = COALESCE(?, probability),
           active = COALESCE(?, active), entry_requirements = COALESCE(?::jsonb, entry_requirements) WHERE id = ?`,
        [b.name, b.sort, b.probability, b.active, b.entry_requirements ? JSON.stringify(b.entry_requirements) : null, id],
      );
      // Open deals without an audited override follow the configured stage probability.
      if (b.probability !== undefined) {
        await this.db.query(`UPDATE deals SET probability = ? WHERE stage_id = ? AND outcome = 'open' AND NOT probability_override`, [b.probability, id]);
      }
      await this.events.audit(u, 'deal_stage', id, 'updated', before, b);
    });
    return this.db.one('SELECT * FROM deal_stages WHERE id = ?', [id]);
  }

  // ---------------- Message templates ----------------
  @Post('templates')
  @RequirePerm(P.CONFIG_MANAGE)
  async createTemplate(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(
      z.object({
        channel: z.enum(['email', 'whatsapp', 'sms']),
        name: z.string().min(2).max(120),
        subject: z.string().max(200).nullable().optional(),
        body: z.string().min(1).max(5000),
        external_template_id: z.string().max(200).nullable().optional(),
      }),
      body,
    );
    const id = uuid();
    await this.db.query('INSERT INTO message_templates (id, channel, name, subject, body, external_template_id) VALUES (?, ?, ?, ?, ?, ?)', [
      id, b.channel, b.name, b.subject ?? null, b.body, b.external_template_id ?? null,
    ]);
    await this.events.audit(u, 'message_template', id, 'created', null, b);
    return this.db.one('SELECT * FROM message_templates WHERE id = ?', [id]);
  }

  @Patch('templates/:id')
  @RequirePerm(P.CONFIG_MANAGE)
  async updateTemplate(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(z.object({ name: z.string().optional(), subject: z.string().nullable().optional(), body: z.string().optional(), approved: z.boolean().optional() }), body);
    const editingContent = b.body !== undefined || b.subject !== undefined;
    await this.db.query(
      `UPDATE message_templates SET name = COALESCE(?, name), subject = COALESCE(?, subject), body = COALESCE(?, body),
         approved = CASE WHEN ? THEN FALSE ELSE COALESCE(?, approved) END,
         approved_by = CASE WHEN ? = TRUE THEN ? ELSE approved_by END WHERE id = ?`,
      [b.name, b.subject, b.body, editingContent && b.approved === undefined, b.approved, b.approved ?? false, u.id, id],
    );
    await this.events.audit(u, 'message_template', id, b.approved ? 'approved' : 'updated', null, b);
    return this.db.one('SELECT * FROM message_templates WHERE id = ?', [id]);
  }

  // ---------------- Settings ----------------
  @Get('settings')
  @RequirePerm(P.CONFIG_MANAGE)
  async getSettings() {
    return this.settings.all();
  }

  @Put('settings/:key')
  @RequirePerm(P.CONFIG_MANAGE)
  async putSetting(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() body: any) {
    if (!(key in SETTING_DEFAULTS)) throw notFound('Setting');
    if (key === 'ai' && !can(u, P.AI_MANAGE)) throw forbidden();
    const value = validateSetting(key, body?.value);
    const before = await this.settings.get(key);
    await this.db.tx(async () => {
      await this.settings.set(key, value, u.id);
      await this.events.audit(u, 'setting', null, `setting:${key}`, before, value);
    });
    return this.settings.get(key);
  }
}

function pickAi(ai: any) {
  return { enabled: ai.enabled, provider: ai.provider, features: ai.features };
}

function validateSetting(key: string, value: any) {
  const hhmm = z.string().regex(/^\d{2}:\d{2}$/);
  const schemas: Record<string, z.ZodTypeAny> = {
    company: z.object({ name: z.string().min(2), base_currency: z.string().length(3), default_timezone: z.string() }),
    working_hours: z.object({
      timezone: z.string(),
      days: z.array(z.number().int().min(0).max(6)),
      start: hhmm,
      end: hhmm,
      holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
    }),
    sla: z.object({
      first_response_minutes: z.number().int().min(1),
      unassigned_alert_minutes: z.number().int().min(1),
      escalate_after_minutes: z.number().int().min(1),
      proposal_followup_days: z.number().int().min(1),
      close_date_grace_days: z.number().int().min(0),
      first_contact_task_minutes: z.number().int().min(1),
    }),
    assignment: z.object({
      mode: z.enum(['round_robin', 'workload', 'manual']),
      eligible_user_ids: z.array(z.string().uuid()),
      last_assigned_user_id: z.string().uuid().nullable().optional(),
    }),
    qualification_required_fields: z.array(z.string()),
    win_policy: z.object({ require_evidence: z.boolean(), require_final_value: z.boolean() }),
    digest: z.object({ enabled: z.boolean(), hour_local: z.number().int().min(0).max(23) }),
    signup: z.object({ enabled: z.boolean(), role: z.enum(['sales_exec', 'sales_manager', 'lead_ops', 'finance']) }),
    ai: z.object({
      enabled: z.boolean(),
      provider: z.enum(['mock', 'anthropic']),
      model: z.string().min(1),
      allow_external_providers: z.boolean(),
      redact_pii: z.boolean(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh']),
      timeout_ms: z.number().int().min(1000).max(600000),
      max_output_tokens: z.number().int().min(256).max(64000),
      features: z.record(z.boolean()),
    }),
    communication: z.object({ rate_limit_per_minute: z.number().int().min(1).max(1000) }),
    payment_reminders: z.object({
      enabled: z.boolean(),
      interval_days: z.number().int().min(1).max(90),
      max_reminders: z.number().int().min(1).max(50),
      subject: z.string().min(3).max(200),
      body: z.string().min(10).max(5000).refine((t) => t.includes('{{payment_link}}'), 'The message must include {{payment_link}}'),
    }),
    meeting_reminders: z.object({
      enabled: z.boolean(),
      hours_before: z.number().int().min(1).max(168),
      subject: z.string().min(3).max(200),
      body: z.string().min(10).max(5000).refine((t) => t.includes('{{when}}'), 'The message must include {{when}}'),
    }),
  };
  const v = parse(schemas[key], value);
  if (key === 'working_hours' || key === 'company') {
    const tz = (v as any).timezone ?? (v as any).default_timezone;
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
    } catch {
      throw badRequest('Unknown timezone');
    }
  }
  if (key === 'ai' && (v as any).provider === 'anthropic' && !(v as any).allow_external_providers) {
    throw badRequest('Enable "allow_external_providers" (data governance approval) before selecting an external AI provider');
  }
  return v;
}
