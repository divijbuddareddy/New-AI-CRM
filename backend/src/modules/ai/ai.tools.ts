import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, can } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, forbidden, parse, unprocessable } from '../../common/http';
import { uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { LeadsService } from '../leads/leads.service';
import { DealsService } from '../deals/deals.service';
import { ActivitiesService, taskInput } from '../activities/activities.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { AutomationService } from '../automation/automation.service';
import { AiToolDef } from './ai.provider';

/**
 * AI tool gateway. The model never touches the database directly: it may only call the
 * allowlisted tools below, each executed *as the requesting user* through the normal
 * services, so RBAC permissions and record scope apply exactly as in the UI.
 * "propose_*" tools never mutate CRM data; they create pending ai_approvals that a human
 * must approve before anything changes.
 */
interface ToolSpec extends AiToolDef {
  kind: 'read' | 'propose';
  perms: string[];
  run: (user: AuthUser, input: any, ctx: ToolContext) => Promise<any>;
}

export interface ToolContext {
  feature: string;
  proposals: any[];
}

const id = z.string().uuid();
const refType = z.enum(['lead', 'deal', 'organization', 'contact']);

const slimLead = (l: any) => ({
  id: l.id,
  full_name: l.full_name,
  company_name: l.company_name,
  designation: l.designation,
  email: l.email,
  phone: l.phone_raw ?? l.phone,
  lifecycle_status: l.lifecycle_status,
  priority: l.priority,
  rating: l.rating,
  region: l.region,
  channel: l.channel,
  source: l.source?.name ?? l.source_name ?? null,
  service: l.service?.name ?? l.service_name ?? null,
  owner: l.owner?.full_name ?? l.owner_name ?? null,
  message: l.message ? String(l.message).slice(0, 2000) : null,
  qualification: l.qualification ?? {},
  disqualification_reason: l.disqualification_reason ?? null,
  created_at: l.created_at,
  first_response_at: l.first_response_at,
  last_activity_at: l.last_activity_at,
  next_action_at: l.next_action_at,
  deals: (l.deals ?? []).map((d: any) => ({ id: d.id, title: d.title, stage: d.stage_name, outcome: d.outcome })),
});

const slimDeal = (d: any) => ({
  id: d.id,
  title: d.title,
  stage: d.stage_name,
  stage_key: d.stage_slug,
  outcome: d.outcome,
  amount: d.amount ?? null,
  currency: d.currency,
  probability: d.probability ?? null,
  expected_close_at: d.expected_close_at,
  organization: d.company_name ?? null,
  owner: d.owner_name ?? null,
  needs_summary: d.needs_summary ?? null,
  scope_summary: d.scope_summary ?? null,
  decision_process: d.decision_process ?? null,
  loss_reason: d.loss_reason ?? null,
  stage_requirements_unmet: d.stage_requirements_unmet ?? [],
  stakeholders: (d.stakeholders ?? []).map((s: any) => ({ name: s.full_name, role: s.role, designation: s.designation })),
  proposals: (d.proposals ?? []).map((p: any) => ({ id: p.id, status: p.status, title: p.title, amount: p.amount ?? null })),
  last_activity_at: d.last_activity_at,
  created_at: d.created_at,
});

@Injectable()
export class AiToolbox {
  private readonly specs: Record<string, ToolSpec>;

  constructor(
    private db: Db,
    private events: EventsService,
    private leads: LeadsService,
    private deals: DealsService,
    private activities: ActivitiesService,
    private dashboard: DashboardService,
    private automation: AutomationService,
  ) {
    const list: ToolSpec[] = [
      {
        name: 'get_lead',
        description: 'Fetch one lead (contact details, status, source, qualification notes, linked deals) by id.',
        kind: 'read',
        perms: [P.LEAD_READ],
        input_schema: { type: 'object', properties: { lead_id: { type: 'string', description: 'Lead UUID' } }, required: ['lead_id'], additionalProperties: false },
        run: async (u, i) => slimLead(await this.leads.get(u, parse(id, i.lead_id))),
      },
      {
        name: 'get_deal',
        description: 'Fetch one deal (stage, amount if permitted, stakeholders, proposals, unmet stage requirements) by id.',
        kind: 'read',
        perms: [P.DEAL_READ],
        input_schema: { type: 'object', properties: { deal_id: { type: 'string', description: 'Deal UUID' } }, required: ['deal_id'], additionalProperties: false },
        run: async (u, i) => slimDeal(await this.deals.get(u, parse(id, i.deal_id))),
      },
      {
        name: 'get_timeline',
        description: 'Recent activities (calls, meetings, emails, notes) and tasks for a lead, deal, organization or contact, newest first.',
        kind: 'read',
        perms: [],
        input_schema: {
          type: 'object',
          properties: {
            reference_type: { type: 'string', enum: ['lead', 'deal', 'organization', 'contact'] },
            reference_id: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 50 },
          },
          required: ['reference_type', 'reference_id'],
          additionalProperties: false,
        },
        run: async (u, i) => {
          const t = await this.activities.timeline(u, parse(refType, i.reference_type), parse(id, i.reference_id));
          const limit = Math.min(Number(i.limit) || 20, 50);
          return {
            activities: t.activities.slice(0, limit).map((a: any) => ({
              type: a.activity_type, direction: a.direction, subject: a.subject, body: a.body ? String(a.body).slice(0, 1500) : null,
              outcome: a.outcome, occurred_at: a.occurred_at, actor: a.actor_name,
            })),
            tasks: t.tasks.slice(0, limit).map((k: any) => ({ subject: k.subject, status: k.status, due_at: k.due_at, owner: k.owner_name, task_type: k.task_type })),
          };
        },
      },
      {
        name: 'search_leads',
        description: 'Search leads visible to the user. Returns up to 25 rows and the total count.',
        kind: 'read',
        perms: [P.LEAD_READ],
        input_schema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Free text: name, company, email or phone' },
            view: { type: 'string', enum: ['my_active', 'new_today', 'unassigned', 'due_today', 'overdue', 'missing_next_action', 'nurture', 'disqualified', 'active'] },
            lifecycle_status: { type: 'string' },
            created_from: { type: 'string', description: 'YYYY-MM-DD' },
            created_to: { type: 'string', description: 'YYYY-MM-DD' },
          },
          additionalProperties: false,
        },
        run: async (u, i) => {
          const r: any = await this.leads.list(u, { ...i }, 1, 25);
          return { total: r.total, rows: r.items.map((l: any) => slimLead(l)) };
        },
      },
      {
        name: 'search_deals',
        description: 'Search deals visible to the user. Returns up to 25 rows and the total count.',
        kind: 'read',
        perms: [P.DEAL_READ],
        input_schema: {
          type: 'object',
          properties: {
            q: { type: 'string' },
            stage: { type: 'string', description: 'Stage key, e.g. proposal_sent' },
            outcome: { type: 'string', enum: ['open', 'won', 'lost'] },
          },
          additionalProperties: false,
        },
        run: async (u, i) => {
          const r: any = await this.deals.list(u, { ...i }, 1, 25);
          return { total: r.total, rows: r.items.map((d: any) => slimDeal(d)) };
        },
      },
      {
        name: 'pipeline_forecast',
        description: 'Weighted pipeline forecast by stage and expected close month for deals the user can see.',
        kind: 'read',
        perms: [P.DEAL_READ],
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (u) => this.deals.forecast(u, {}),
      },
      {
        name: 'dashboard_summary',
        description: 'Role-scoped KPI tiles (lead volume, response times, follow-ups, pipeline, won revenue) for a date range.',
        kind: 'read',
        perms: [P.DASHBOARD],
        input_schema: {
          type: 'object',
          properties: { from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' } },
          additionalProperties: false,
        },
        run: async (u, i) => {
          const s: any = await this.dashboard.summary(u, { from: i.from, to: i.to });
          return stripHrefs(s);
        },
      },
      {
        name: 'list_automation_rules',
        description: 'List existing automation rules (key, trigger, conditions, actions, enabled).',
        kind: 'read',
        perms: [P.AUTOMATION_MANAGE],
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
        run: async () =>
          this.db.query('SELECT key, name, description, trigger_event, selector, conditions, actions, enabled FROM automation_rules ORDER BY priority, key'),
      },
      {
        name: 'propose_task',
        description: 'Propose a follow-up task on a record. Does NOT create it: a person must approve the proposal first.',
        kind: 'propose',
        perms: [P.TASK_WRITE],
        input_schema: {
          type: 'object',
          properties: {
            reference_type: { type: 'string', enum: ['lead', 'deal', 'organization', 'contact'] },
            reference_id: { type: 'string' },
            subject: { type: 'string' },
            task_type: { type: 'string', enum: ['follow_up', 'call', 'meeting', 'email', 'whatsapp', 'todo', 'review'] },
            due_in_days: { type: 'integer', minimum: 0, maximum: 90 },
            priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
            rationale: { type: 'string', description: 'Why this task is the right next step' },
          },
          required: ['reference_type', 'reference_id', 'subject', 'due_in_days', 'rationale'],
          additionalProperties: false,
        },
        run: async (u, i, ctx) => {
          const due = new Date(Date.now() + (Number(i.due_in_days) || 1) * 86400000);
          due.setUTCHours(5, 30, 0, 0); // 11:00 IST
          const args = parse(taskInput, {
            subject: i.subject, task_type: i.task_type ?? 'follow_up', reference_type: i.reference_type, reference_id: i.reference_id,
            due_at: due.toISOString(), priority: i.priority ?? 'medium',
          });
          await this.assertVisible(u, args.reference_type!, args.reference_id!);
          return this.propose(u, ctx, 'propose_task', { ...args, due_at: due.toISOString() }, i.rationale);
        },
      },
      {
        name: 'propose_lead_update',
        description: 'Propose updating qualification notes or priority on a lead. Does NOT apply it: a person must approve.',
        kind: 'propose',
        perms: [P.LEAD_UPDATE],
        input_schema: {
          type: 'object',
          properties: {
            lead_id: { type: 'string' },
            priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
            qualification: {
              type: 'object',
              properties: {
                problem: { type: 'string' }, urgency: { type: 'string' }, budget_range: { type: 'string' },
                decision_maker: { type: 'string' }, timeline: { type: 'string' },
              },
              additionalProperties: false,
            },
            rationale: { type: 'string' },
          },
          required: ['lead_id', 'rationale'],
          additionalProperties: false,
        },
        run: async (u, i, ctx) => {
          await this.assertVisible(u, 'lead', parse(id, i.lead_id));
          if (!i.priority && !i.qualification) throw badRequest('Nothing to update');
          const args: any = { lead_id: i.lead_id };
          if (i.priority) args.priority = i.priority;
          if (i.qualification) args.qualification = i.qualification;
          return this.propose(u, ctx, 'propose_lead_update', args, i.rationale);
        },
      },
      {
        name: 'propose_automation_rule',
        description:
          'Propose a new automation rule. It is validated against the action allowlist, and if approved it is created DISABLED for a manager to review and enable.',
        kind: 'propose',
        perms: [P.AUTOMATION_MANAGE],
        input_schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            description: { type: 'string' },
            trigger_event: { type: 'string', description: 'Event type such as lead.created, deal.stage_changed, or schedule.scan' },
            selector: { type: 'object', description: 'Only for schedule.scan: {name, params, dedupe}' },
            conditions: { type: 'array', items: { type: 'object' } },
            actions: { type: 'array', items: { type: 'object' } },
            rationale: { type: 'string' },
          },
          required: ['name', 'trigger_event', 'conditions', 'actions', 'rationale'],
          additionalProperties: false,
        },
        run: async (u, i, ctx) => {
          const def = { name: String(i.name).slice(0, 160), description: i.description ?? null, trigger_event: i.trigger_event, selector: i.selector ?? null, conditions: i.conditions ?? [], actions: i.actions ?? [] };
          const errors = this.automation.validateRuleDefinition(def);
          if (errors.length) throw unprocessable('Invalid rule definition', errors);
          return this.propose(u, ctx, 'propose_automation_rule', def, i.rationale);
        },
      },
    ];
    this.specs = Object.fromEntries(list.map((s) => [s.name, s]));
  }

  defs(names: string[], user: AuthUser): AiToolDef[] {
    return names
      .map((n) => this.specs[n])
      .filter((s) => s && s.perms.every((p) => can(user, p)))
      .map((s) => ({ name: s.name, description: s.description, input_schema: s.input_schema }));
  }

  /** Execute an allowlisted tool as `user`, re-checking the allowlist and permissions. */
  async execute(user: AuthUser, allowed: string[], name: string, input: any, ctx: ToolContext) {
    const spec = this.specs[name];
    if (!spec || !allowed.includes(name)) throw forbidden(`Tool "${name}" is not available to this feature`);
    for (const p of spec.perms) if (!can(user, p)) throw forbidden(`Tool "${name}" requires permission ${p}`);
    return spec.run(user, input ?? {}, ctx);
  }

  private async assertVisible(user: AuthUser, type: string, refId: string) {
    if (type === 'lead') await this.leads.get(user, refId);
    else if (type === 'deal') await this.deals.get(user, refId);
    else await this.activities.timeline(user, type as any, refId);
  }

  private async propose(user: AuthUser, ctx: ToolContext, tool: string, args: any, rationale?: string) {
    const approvalId = uuid();
    await this.db.query('INSERT INTO ai_approvals (id, requested_by, feature, tool, args, rationale) VALUES (?, ?, ?, ?, ?, ?)', [
      approvalId, user.id, ctx.feature, tool, JSON.stringify(args), rationale ? String(rationale).slice(0, 2000) : null,
    ]);
    await this.events.audit(user, 'ai_approval', approvalId, 'proposed', null, { tool, args });
    const p = { approval_id: approvalId, tool, args, rationale: rationale ?? null, status: 'pending' };
    ctx.proposals.push(p);
    return { approval_id: approvalId, status: 'pending_human_approval' };
  }
}

function stripHrefs(v: any): any {
  if (Array.isArray(v)) return v.map(stripHrefs);
  if (v && typeof v === 'object') {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'href' && k !== 'drill') o[k] = stripHrefs(x);
    return o;
  }
  return v;
}
