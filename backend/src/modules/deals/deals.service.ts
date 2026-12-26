import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, can, requirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, conflict, notFound, parse, unprocessable } from '../../common/http';
import { Where, assertCanSeeOwner, loadScoped, scopeFilter } from '../../common/scope';
import { addDays, dateRangeUtc, localDate, uuid } from '../../common/util';
import { EVENTS, EventsService, diff } from '../../core/events.service';
import { SettingsService } from '../../core/settings.service';
import { ActivitiesService } from '../activities/activities.service';
import { syncLeadFromDeal } from '../sales/pipeline';

export const FINANCIAL_FIELDS = ['amount', 'final_value', 'recurring_value'];

const REQUIREMENT_LABELS: Record<string, string> = {
  meeting_logged: 'A discovery meeting must be logged (meeting activity or completed meeting task)',
  needs_summary: 'Needs / pain points summary is required',
  scope_summary: 'Scope, assumptions and delivery estimate summary is required',
  amount: 'Deal value is required',
  expected_close_at: 'Expected close date is required',
  proposal_sent: 'A proposal must be recorded as sent',
  decision_process: 'Decision process is required',
  primary_contact: 'A primary contact is required',
};

const dealEditable = z.object({
  title: z.string().min(2).max(200).optional(),
  organization_id: z.string().uuid().nullable().optional(),
  primary_contact_id: z.string().uuid().nullable().optional(),
  service_category_id: z.string().uuid().nullable().optional(),
  amount: z.number().min(0).nullable().optional(),
  currency: z.string().length(3).optional(),
  recurring_value: z.number().min(0).nullable().optional(),
  term_months: z.number().int().min(0).max(240).nullable().optional(),
  expected_close_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  needs_summary: z.string().max(10000).nullable().optional(),
  scope_summary: z.string().max(10000).nullable().optional(),
  decision_process: z.string().max(5000).nullable().optional(),
  risks: z.string().max(5000).nullable().optional(),
  competitor: z.string().max(200).nullable().optional(),
  owner_id: z.string().uuid().optional(),
});

@Injectable()
export class DealsService {
  constructor(private db: Db, private events: EventsService, private settings: SettingsService, private activities: ActivitiesService) {}

  mask(user: AuthUser, deal: any) {
    if (!deal || can(user, P.DEAL_FINANCIALS)) return deal;
    const d = { ...deal };
    for (const f of [...FINANCIAL_FIELDS, 'weighted_amount']) if (f in d) d[f] = null;
    return d;
  }

  filter(user: AuthUser, q: any): Where {
    const w = new Where().add('d.archived_at IS NULL').merge(scopeFilter(user, 'deal', 'd'));
    const tz = user.timezone;
    const now = q.as_of ? new Date(q.as_of) : new Date();
    const today = localDate(now, tz);
    switch (q.view) {
      case 'my_open':
        w.add(`d.owner_id = ? AND d.outcome = 'open'`, user.id);
        break;
      case 'open':
        w.add(`d.outcome = 'open'`);
        break;
      case 'won':
        w.add(`d.outcome = 'won'`);
        break;
      case 'lost':
        w.add(`d.outcome = 'lost'`);
        break;
      case 'close_overdue':
        w.add(`d.outcome = 'open' AND d.expected_close_at < ?::date`, today);
        break;
      case 'closing_this_month':
        w.add(`d.outcome = 'open' AND date_trunc('month', d.expected_close_at) = date_trunc('month', ?::date)`, today);
        break;
      case 'missing_next_action':
        w.add(`d.outcome = 'open' AND d.next_action_at IS NULL`);
        break;
    }
    w.addIf(q.outcome, 'd.outcome = ANY(?::text[])', String(q.outcome ?? '').split(','));
    w.addIf(q.stage_id, 'd.stage_id = ANY(?::uuid[])', String(q.stage_id ?? '').split(','));
    w.addIf(q.pipeline_id, 'd.pipeline_id = ?', q.pipeline_id);
    if (q.owner_id === 'me') w.add('d.owner_id = ?', user.id);
    else w.addIf(q.owner_id, 'd.owner_id = ?', q.owner_id);
    if (q.team_id) w.add('d.owner_id IN (SELECT user_id FROM team_memberships WHERE team_id = ? AND ended_at IS NULL)', q.team_id);
    w.addIf(q.service_id, 'd.service_category_id = ?', q.service_id);
    w.addIf(q.organization_id, 'd.organization_id = ?', q.organization_id);
    w.addIf(q.source_id, 'd.lead_id IN (SELECT id FROM leads WHERE source_id = ?)', q.source_id);
    if (q.expected_from) w.add('d.expected_close_at >= ?::date', q.expected_from);
    if (q.expected_to) w.add('d.expected_close_at <= ?::date', q.expected_to);
    if (q.expected_month) w.add(`to_char(d.expected_close_at, 'YYYY-MM') = ?`, q.expected_month);
    if (q.closed_from || q.closed_to) {
      const r = dateRangeUtc(q.closed_from, q.closed_to, tz);
      w.addIf(r.start, 'd.closed_at >= ?', r.start);
      w.addIf(r.end, 'd.closed_at < ?', r.end);
    }
    if (q.created_from || q.created_to) {
      const r = dateRangeUtc(q.created_from, q.created_to, tz);
      w.addIf(r.start, 'd.created_at >= ?', r.start);
      w.addIf(r.end, 'd.created_at < ?', r.end);
    }
    if (q.stage_age_min_days) w.add(`d.outcome = 'open' AND d.stage_entered_at < ?`, new Date(now.getTime() - Number(q.stage_age_min_days) * 86400000));
    if (q.stage_age_max_days) w.add(`d.outcome = 'open' AND d.stage_entered_at >= ?`, new Date(now.getTime() - Number(q.stage_age_max_days) * 86400000));
    w.addIf(q.loss_reason, 'd.loss_reason = ?', q.loss_reason);
    if (q.q) {
      const s = `%${String(q.q).trim()}%`;
      w.add('d.title ILIKE ? OR EXISTS (SELECT 1 FROM organizations o WHERE o.id = d.organization_id AND o.company_name ILIKE ?)', s, s);
    }
    return w;
  }

  private selectSql(where: string) {
    return `SELECT d.*, ds.name AS stage_name, ds.slug AS stage_slug, ds.sort AS stage_sort, u.full_name AS owner_name, o.company_name,
              c.full_name AS contact_name, sc.name AS service_name, (COALESCE(d.amount, 0) * d.probability / 100.0) AS weighted_amount,
              EXTRACT(EPOCH FROM (now() - d.stage_entered_at))::int / 86400 AS days_in_stage,
              (d.outcome = 'open' AND d.expected_close_at < CURRENT_DATE) AS close_overdue
            FROM deals d
            JOIN deal_stages ds ON ds.id = d.stage_id
            LEFT JOIN users u ON u.id = d.owner_id
            LEFT JOIN organizations o ON o.id = d.organization_id
            LEFT JOIN contacts c ON c.id = d.primary_contact_id
            LEFT JOIN service_categories sc ON sc.id = d.service_category_id
            WHERE ${where}`;
  }

  async list(user: AuthUser, q: any, page: number, pageSize: number) {
    const w = this.filter(user, q);
    const sorts: Record<string, string> = {
      created: 'd.created_at', amount: 'd.amount', close: 'd.expected_close_at', stage: 'ds.sort', title: 'd.title', updated: 'd.updated_at',
    };
    const key = String(q.sort ?? '-created');
    const col = sorts[key.replace(/^-/, '')] ?? 'd.created_at';
    const dir = key.startsWith('-') ? 'DESC' : 'ASC';
    const items = await this.db.query(`${this.selectSql(w.sql)} ORDER BY ${col} ${dir} NULLS LAST, d.id LIMIT ? OFFSET ?`, [...w.params, pageSize, (page - 1) * pageSize]);
    const total = await this.count(user, q);
    return { items: items.map((d) => this.mask(user, d)), page, page_size: pageSize, total };
  }

  async count(user: AuthUser, q: any) {
    const w = this.filter(user, q);
    return (await this.db.one<any>(`SELECT count(*)::int AS c FROM deals d WHERE ${w.sql}`, w.params)).c as number;
  }

  /** Kanban: open deals grouped by stage (plus recent closed). */
  async board(user: AuthUser, q: any) {
    const pipeline = q.pipeline_id
      ? await this.db.one<any>('SELECT * FROM pipelines WHERE id = ?', [q.pipeline_id])
      : await this.db.one<any>('SELECT * FROM pipelines WHERE is_default LIMIT 1');
    if (!pipeline) throw notFound('Pipeline');
    const stages = await this.db.query<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND active ORDER BY sort', [pipeline.id]);
    const w = this.filter(user, { ...q, pipeline_id: pipeline.id });
    const recentClosed = new Date(Date.now() - 30 * 86400000);
    w.add(`d.outcome = 'open' OR d.closed_at >= ?`, recentClosed);
    const deals = await this.db.query<any>(`${this.selectSql(w.sql)} ORDER BY d.expected_close_at ASC NULLS LAST LIMIT 1000`, w.params);
    return {
      pipeline,
      columns: stages.map((s) => {
        const ds = deals.filter((d) => d.stage_id === s.id).map((d) => this.mask(user, d));
        return {
          stage: s,
          deals: ds,
          count: ds.length,
          amount: can(user, P.DEAL_FINANCIALS) ? ds.reduce((a, d) => a + (d.amount ?? 0), 0) : null,
          weighted: can(user, P.DEAL_FINANCIALS) ? ds.reduce((a, d) => a + (d.weighted_amount ?? 0), 0) : null,
        };
      }),
    };
  }

  async get(user: AuthUser, id: string) {
    requirePerm(user, P.DEAL_READ);
    await loadScoped(this.db, user, 'deal', id);
    const deal = await this.db.one<any>(this.selectSql('d.id = ?'), [id]);
    const [stakeholders, history, proposals, lead, revenue, handoff, stages, shares] = await Promise.all([
      this.db.query('SELECT s.*, c.full_name, c.email, c.phone_raw, c.designation FROM deal_stakeholders s JOIN contacts c ON c.id = s.contact_id WHERE s.deal_id = ?', [id]),
      this.db.query(
        `SELECT h.*, fs.name AS from_stage_name, ts.name AS to_stage_name, u.full_name AS changed_by_name
           FROM deal_stage_history h LEFT JOIN deal_stages fs ON fs.id = h.from_stage_id JOIN deal_stages ts ON ts.id = h.to_stage_id
           LEFT JOIN users u ON u.id = h.changed_by WHERE h.deal_id = ? ORDER BY h.changed_at DESC`,
        [id],
      ),
      this.db.query('SELECT * FROM proposals WHERE deal_id = ? ORDER BY created_at DESC', [id]),
      deal.lead_id
        ? this.db.one<any>('SELECT l.id, l.full_name, l.created_at, s.name AS source_name, c.name AS campaign_name FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id LEFT JOIN campaigns c ON c.id = l.campaign_id WHERE l.id = ?', [deal.lead_id])
        : null,
      can(user, P.REVENUE_READ) ? this.db.query('SELECT * FROM external_revenue_references WHERE deal_id = ? ORDER BY doc_date', [id]) : [],
      this.db.one('SELECT * FROM handoffs WHERE deal_id = ?', [id]),
      this.db.query('SELECT * FROM deal_stages WHERE pipeline_id = ? AND active ORDER BY sort', [deal.pipeline_id]),
      this.db.query('SELECT rs.user_id, u.full_name FROM record_shares rs JOIN users u ON u.id = rs.user_id WHERE rs.entity_type = ? AND rs.entity_id = ?', ['deal', id]),
    ]);
    const unmet: Record<string, string[]> = {};
    for (const s of stages.filter((s: any) => !s.is_won && !s.is_lost)) unmet[s.id] = await this.unmetRequirements(deal, s, stages);
    return {
      ...this.mask(user, deal),
      stakeholders,
      stage_history: history,
      proposals: can(user, P.DEAL_FINANCIALS) ? proposals : proposals.map((p: any) => ({ ...p, amount: null })),
      lead,
      external_revenue_references: revenue,
      handoff,
      stages,
      stage_requirements_unmet: unmet,
      shared_with: shares,
    };
  }

  async create(user: AuthUser, body: any) {
    requirePerm(user, P.DEAL_CREATE);
    const b = parse(dealEditable.extend({ title: z.string().min(2).max(200), stage_id: z.string().uuid().optional(), lead_id: z.string().uuid().nullable().optional() }), body);
    if (b.lead_id) throw badRequest('Use lead conversion to create a deal from a lead');
    const ownerId = b.owner_id ?? user.id;
    assertCanSeeOwner(user, ownerId);
    const pipeline = await this.db.one<any>('SELECT id FROM pipelines WHERE is_default LIMIT 1');
    const stage = b.stage_id
      ? await this.db.one<any>('SELECT * FROM deal_stages WHERE id = ? AND NOT is_won AND NOT is_lost AND active', [b.stage_id])
      : await this.db.one<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND NOT is_won AND NOT is_lost AND active ORDER BY sort LIMIT 1', [pipeline.id]);
    if (!stage) throw badRequest('Invalid stage');
    const company = await this.settings.get('company');
    const id = uuid();
    return this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO deals (id, title, organization_id, primary_contact_id, service_category_id, pipeline_id, stage_id, owner_id, amount, currency, recurring_value,
           term_months, probability, expected_close_at, needs_summary, scope_summary, decision_process, risks, competitor, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, b.title, b.organization_id ?? null, b.primary_contact_id ?? null, b.service_category_id ?? null, stage.pipeline_id, stage.id, ownerId,
          b.amount ?? null, b.currency ?? company.base_currency, b.recurring_value ?? null, b.term_months ?? null, stage.probability,
          b.expected_close_at ?? null, b.needs_summary ?? null, b.scope_summary ?? null, b.decision_process ?? null, b.risks ?? null, b.competitor ?? null, user.id, user.id,
        ],
      );
      await this.db.query('INSERT INTO deal_stage_history (id, deal_id, to_stage_id, changed_by, reason) VALUES (?, ?, ?, ?, ?)', [uuid(), id, stage.id, user.id, 'Deal created']);
      await this.events.audit(user, 'deal', id, 'created', null, b);
      await this.events.emit(EVENTS.DEAL_CREATED, 'deal', id, { deal_id: id, owner_id: ownerId, stage_id: stage.id }, user);
      return this.db.one('SELECT * FROM deals WHERE id = ?', [id]);
    });
  }

  async update(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.DEAL_UPDATE);
    const b = parse(
      dealEditable.extend({
        version: z.number().int(),
        probability: z.number().min(0).max(100).optional(),
        probability_reason: z.string().max(300).optional(),
        clear_probability_override: z.boolean().optional(),
      }),
      body,
    );
    const before = await loadScoped<any>(this.db, user, 'deal', id);
    if (before.outcome !== 'open') {
      const allowedClosed = ['title', 'needs_summary', 'scope_summary', 'risks', 'competitor'];
      const bad = Object.keys(b).filter((k) => !['version', ...allowedClosed].includes(k));
      if (bad.length) throw badRequest(`Closed deals cannot change: ${bad.join(', ')}. Reopen the deal first.`);
    }
    if (('amount' in b || 'recurring_value' in b) && !can(user, P.DEAL_FINANCIALS)) throw badRequest('You cannot edit financial fields');
    if (b.owner_id && b.owner_id !== before.owner_id) {
      requirePerm(user, P.LEAD_ASSIGN);
      assertCanSeeOwner(user, b.owner_id);
    }
    const patch: any = {};
    for (const k of Object.keys(dealEditable.shape)) if (k in b) patch[k] = (b as any)[k];
    let reason: string | null = null;
    if (b.probability !== undefined) {
      requirePerm(user, P.PROBABILITY_OVERRIDE);
      if (!b.probability_reason) throw unprocessable('Probability override requires a reason', [{ field: 'probability_reason', message: 'Required' }]);
      patch.probability = b.probability;
      patch.probability_override = true;
      reason = `Probability override: ${b.probability_reason}`;
    }
    if (b.clear_probability_override) {
      const stage = await this.db.one<any>('SELECT probability FROM deal_stages WHERE id = ?', [before.stage_id]);
      patch.probability = stage.probability;
      patch.probability_override = false;
    }
    const d = diff(
      { ...before, expected_close_at: before.expected_close_at ? toDateStr(before.expected_close_at) : null },
      patch,
    );
    return this.db.tx(async () => {
      if (d.changed.length) {
        const res = await this.db.query(
          `UPDATE deals SET ${d.changed.map((k) => `${k} = ?`).join(', ')}, version = version + 1, updated_by = ?, updated_at = now() WHERE id = ? AND version = ? RETURNING id`,
          [...d.changed.map((k) => patch[k]), user.id, id, b.version],
        );
        if (!res.length) throw conflict('This deal was changed by someone else. Reload and try again.');
        await this.events.audit(user, 'deal', id, 'updated', d.before, d.after, reason);
        await this.events.emit(EVENTS.DEAL_UPDATED, 'deal', id, { deal_id: id, changed: d.changed }, user);
      } else if (before.version !== b.version) throw conflict('This deal was changed by someone else. Reload and try again.');
      return this.mask(user, await this.db.one('SELECT * FROM deals WHERE id = ?', [id]));
    });
  }

  /** Evaluate cumulative entry requirements for moving into `target`. */
  async unmetRequirements(deal: any, target: any, stages?: any[]): Promise<string[]> {
    stages = stages ?? (await this.db.query<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND active ORDER BY sort', [target.pipeline_id]));
    const current = stages.find((s) => s.id === deal.stage_id);
    const reqs = new Set<string>();
    for (const s of stages) {
      if (s.is_won || s.is_lost) continue;
      if (s.sort <= target.sort && (!current || s.sort > current.sort || s.id === target.id)) (s.entry_requirements ?? []).forEach((r: string) => reqs.add(r));
    }
    const unmet: string[] = [];
    for (const r of reqs) {
      let ok = true;
      switch (r) {
        case 'meeting_logged': {
          const m = await this.db.one(
            `SELECT 1 FROM activities a WHERE a.activity_type = 'meeting' AND (
               (a.reference_type = 'deal' AND a.reference_id = ?) OR a.id IN (SELECT activity_id FROM activity_links WHERE reference_type = 'deal' AND reference_id = ?)) LIMIT 1`,
            [deal.id, deal.id],
          );
          ok = !!m;
          break;
        }
        case 'proposal_sent':
          ok = !!(await this.db.one(`SELECT 1 FROM proposals WHERE deal_id = ? AND status IN ('sent','accepted') LIMIT 1`, [deal.id]));
          break;
        case 'amount':
          ok = deal.amount !== null && Number(deal.amount) > 0;
          break;
        case 'primary_contact':
          ok = !!deal.primary_contact_id;
          break;
        default:
          ok = deal[r] !== null && deal[r] !== undefined && String(deal[r]).trim() !== '';
      }
      if (!ok) unmet.push(r);
    }
    return unmet;
  }

  async moveStage(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.DEAL_UPDATE);
    const b = parse(z.object({ stage_id: z.string().uuid(), reason: z.string().max(500).nullable().optional(), version: z.number().int().optional() }), body);
    await loadScoped(this.db, user, 'deal', id);
    return this.db.tx(async () => {
      const deal = await this.db.one<any>('SELECT * FROM deals WHERE id = ? FOR UPDATE', [id]);
      if (b.version !== undefined && deal.version !== b.version) throw conflict('This deal was changed by someone else. Reload and try again.');
      if (deal.outcome !== 'open') throw badRequest('Closed deals must be reopened before changing stage');
      const target = await this.db.one<any>('SELECT * FROM deal_stages WHERE id = ? AND pipeline_id = ? AND active', [b.stage_id, deal.pipeline_id]);
      if (!target) throw badRequest('Stage not found in this pipeline');
      if (target.is_won || target.is_lost) throw badRequest('Use the Won / Lost actions to close a deal');
      if (target.id === deal.stage_id) return deal;
      const unmet = await this.unmetRequirements(deal, target);
      if (unmet.length) {
        throw unprocessable(
          `Cannot move to ${target.name}: exit criteria incomplete`,
          unmet.map((r) => ({ field: r, message: REQUIREMENT_LABELS[r] ?? r })),
        );
      }
      await this.recordStageChange(user, deal, target, b.reason ?? null);
      await syncLeadFromDeal(this.db, id);
      await this.events.emit(EVENTS.DEAL_STAGE_CHANGED, 'deal', id, { deal_id: id, from_stage_id: deal.stage_id, to_stage_id: target.id }, user);
      return this.mask(user, await this.db.one('SELECT * FROM deals WHERE id = ?', [id]));
    });
  }

  private async recordStageChange(user: AuthUser, deal: any, target: any, reason: string | null, extra: Record<string, any> = {}) {
    const duration = Math.round((Date.now() - new Date(deal.stage_entered_at).getTime()) / 1000);
    const from = await this.db.one<any>('SELECT name FROM deal_stages WHERE id = ?', [deal.stage_id]);
    const sets = ['stage_id = ?', 'stage_entered_at = now()', 'version = version + 1', 'updated_by = ?', 'updated_at = now()'];
    const params: any[] = [target.id, user.id];
    if (!deal.probability_override || target.is_won || target.is_lost) {
      sets.push('probability = ?', 'probability_override = FALSE');
      params.push(target.probability);
    }
    for (const [k, v] of Object.entries(extra)) {
      sets.push(`${k} = ?`);
      params.push(v);
    }
    await this.db.query(`UPDATE deals SET ${sets.join(', ')} WHERE id = ?`, [...params, deal.id]);
    await this.db.query(
      'INSERT INTO deal_stage_history (id, deal_id, from_stage_id, to_stage_id, changed_by, reason, duration_in_stage_seconds) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [uuid(), deal.id, deal.stage_id, target.id, user.id, reason, duration],
    );
    await this.activities.insertActivity(user, {
      activity_type: 'stage_change',
      direction: 'internal',
      subject: `Stage: ${from?.name} -> ${target.name}`,
      body: reason,
      reference_type: 'deal',
      reference_id: deal.id,
    });
    await this.events.audit(user, 'deal', deal.id, 'stage_changed', { stage_id: deal.stage_id }, { stage_id: target.id, ...extra }, reason);
  }

  async win(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.DEAL_CLOSE);
    const b = parse(
      z.object({
        final_value: z.number().min(0).nullable().optional(),
        win_evidence: z.string().max(200).nullable().optional(),
        win_evidence_ref: z.string().max(500).nullable().optional(),
        closed_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        handover_notes: z.string().max(10000).nullable().optional(),
        confirm: z.literal(true),
      }),
      body,
    );
    await loadScoped(this.db, user, 'deal', id);
    const policy = await this.settings.get('win_policy');
    return this.db.tx(async () => {
      const deal = await this.db.one<any>('SELECT * FROM deals WHERE id = ? FOR UPDATE', [id]);
      if (deal.outcome !== 'open') throw badRequest(`Deal is already ${deal.outcome}`);
      const errors: any[] = [];
      const finalValue = b.final_value ?? deal.amount;
      if (policy.require_final_value && (finalValue === null || finalValue === undefined || Number(finalValue) <= 0)) errors.push({ field: 'final_value', message: 'Final deal value is required' });
      if (policy.require_evidence) {
        if (!b.win_evidence) errors.push({ field: 'win_evidence', message: 'Win evidence is required' });
        else if (!(await this.db.one(`SELECT id FROM lookup_values WHERE kind = 'win_evidence' AND name = ? AND active`, [b.win_evidence]))) {
          errors.push({ field: 'win_evidence', message: 'Select a configured win evidence type' });
        }
      }
      if (errors.length) throw unprocessable('Win criteria not met', errors);
      const wonStage = await this.db.one<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND is_won LIMIT 1', [deal.pipeline_id]);
      const tz = user.timezone;
      const closedAt = b.closed_on ? new Date(new Date(dateRangeUtc(b.closed_on, b.closed_on, tz).start!).getTime() + 12 * 3600000) : new Date();
      await this.recordStageChange(user, deal, wonStage, 'Closed won', {
        outcome: 'won',
        closed_at: closedAt,
        final_value: finalValue,
        win_evidence: b.win_evidence ?? null,
        win_evidence_ref: b.win_evidence_ref ?? null,
        handover_notes: b.handover_notes ?? null,
      });
      await syncLeadFromDeal(this.db, id);
      if (deal.organization_id) await this.db.query('UPDATE organizations SET is_customer = TRUE WHERE id = ?', [deal.organization_id]);
      await this.db.query(`UPDATE tasks SET status = 'cancelled' WHERE reference_type = 'deal' AND reference_id = ? AND status = 'open' AND source = 'automation'`, [id]);
      await this.activities.refreshNextAction('deal', id);
      await this.events.emit(EVENTS.DEAL_WON, 'deal', id, { deal_id: id, final_value: finalValue, currency: deal.currency, owner_id: deal.owner_id }, user);
      return this.mask(user, await this.db.one('SELECT * FROM deals WHERE id = ?', [id]));
    });
  }

  async lose(user: AuthUser, id: string, body: any, validate: (event: string, ctx: any) => Promise<any[]>) {
    requirePerm(user, P.DEAL_CLOSE);
    const b = parse(
      z.object({
        loss_reason: z.string().max(200).nullable().optional(),
        loss_notes: z.string().max(5000).nullable().optional(),
        competitor: z.string().max(200).nullable().optional(),
        confirm: z.literal(true),
      }),
      body,
    );
    await loadScoped(this.db, user, 'deal', id);
    return this.db.tx(async () => {
      const deal = await this.db.one<any>('SELECT * FROM deals WHERE id = ? FOR UPDATE', [id]);
      if (deal.outcome !== 'open') throw badRequest(`Deal is already ${deal.outcome}`);
      // AUTO-009 synchronous validation + baseline rule (FR-011: loss reason mandatory)
      const errors = await validate('validate.deal_lost', { deal: { ...deal, ...b } });
      if (!b.loss_reason && !errors.some((e) => e.field === 'loss_reason')) errors.push({ field: 'loss_reason', message: 'Loss reason is required' });
      if (b.loss_reason && !(await this.db.one(`SELECT id FROM lookup_values WHERE kind = 'loss_reason' AND name = ? AND active`, [b.loss_reason]))) {
        errors.push({ field: 'loss_reason', message: 'Select a configured loss reason' });
      }
      if (errors.length) throw unprocessable('Cannot close as Lost', errors);
      const lostStage = await this.db.one<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND is_lost LIMIT 1', [deal.pipeline_id]);
      await this.recordStageChange(user, deal, lostStage, `Closed lost: ${b.loss_reason}`, {
        outcome: 'lost',
        closed_at: new Date(),
        loss_reason: b.loss_reason,
        loss_notes: b.loss_notes ?? null,
        competitor: b.competitor ?? deal.competitor,
      });
      await syncLeadFromDeal(this.db, id);
      await this.db.query(`UPDATE tasks SET status = 'cancelled', updated_at = now() WHERE reference_type = 'deal' AND reference_id = ? AND status = 'open'`, [id]);
      await this.activities.refreshNextAction('deal', id);
      await this.events.emit(EVENTS.DEAL_LOST, 'deal', id, { deal_id: id, loss_reason: b.loss_reason, owner_id: deal.owner_id }, user);
      return this.mask(user, await this.db.one('SELECT * FROM deals WHERE id = ?', [id]));
    });
  }

  async reopen(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.DEAL_REOPEN);
    const b = parse(z.object({ reason: z.string().min(3).max(500), stage_id: z.string().uuid().optional() }), body);
    await loadScoped(this.db, user, 'deal', id);
    return this.db.tx(async () => {
      const deal = await this.db.one<any>('SELECT * FROM deals WHERE id = ? FOR UPDATE', [id]);
      if (deal.outcome === 'open') throw badRequest('Deal is already open');
      const target = b.stage_id
        ? await this.db.one<any>('SELECT * FROM deal_stages WHERE id = ? AND NOT is_won AND NOT is_lost', [b.stage_id])
        : await this.db.one<any>(
            `SELECT s.* FROM deal_stage_history h JOIN deal_stages s ON s.id = h.from_stage_id
              WHERE h.deal_id = ? AND NOT s.is_won AND NOT s.is_lost ORDER BY h.changed_at DESC LIMIT 1`,
            [id],
          );
      const stage = target ?? (await this.db.one<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND NOT is_won AND NOT is_lost ORDER BY sort LIMIT 1', [deal.pipeline_id]));
      await this.recordStageChange(user, deal, stage, `Reopened: ${b.reason}`, {
        outcome: 'open', closed_at: null, final_value: null, loss_reason: null, loss_notes: null, win_evidence: null, win_evidence_ref: null,
      });
      await syncLeadFromDeal(this.db, id);
      await this.events.emit(EVENTS.DEAL_REOPENED, 'deal', id, { deal_id: id, previous_outcome: deal.outcome, reason: b.reason }, user);
      return this.mask(user, await this.db.one('SELECT * FROM deals WHERE id = ?', [id]));
    });
  }

  async setStakeholder(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.DEAL_UPDATE);
    const b = parse(z.object({ contact_id: z.string().uuid(), role: z.string().max(100).nullable().optional(), remove: z.boolean().optional() }), body);
    await loadScoped(this.db, user, 'deal', id);
    if (b.remove) await this.db.query('DELETE FROM deal_stakeholders WHERE deal_id = ? AND contact_id = ?', [id, b.contact_id]);
    else
      await this.db.query(
        'INSERT INTO deal_stakeholders (id, deal_id, contact_id, role) VALUES (?, ?, ?, ?) ON CONFLICT (deal_id, contact_id) DO UPDATE SET role = EXCLUDED.role',
        [uuid(), id, b.contact_id, b.role ?? null],
      );
    await this.events.audit(user, 'deal', id, b.remove ? 'stakeholder_removed' : 'stakeholder_set', null, b);
    return this.db.query('SELECT s.*, c.full_name FROM deal_stakeholders s JOIN contacts c ON c.id = s.contact_id WHERE s.deal_id = ?', [id]);
  }

  async share(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.RECORD_SHARE);
    const b = parse(z.object({ user_ids: z.array(z.string().uuid()), mode: z.enum(['add', 'remove']).default('add') }), body);
    await loadScoped(this.db, user, 'deal', id);
    for (const uid of b.user_ids) {
      if (b.mode === 'add') await this.db.query('INSERT INTO record_shares (entity_type, entity_id, user_id, granted_by) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', ['deal', id, uid, user.id]);
      else await this.db.query('DELETE FROM record_shares WHERE entity_type = ? AND entity_id = ? AND user_id = ?', ['deal', id, uid]);
    }
    await this.events.audit(user, 'deal', id, b.mode === 'add' ? 'shared' : 'unshared', null, b);
    return { ok: true };
  }

  // ---------------------------------------------------------------- proposals
  async createProposal(user: AuthUser, dealId: string, body: any) {
    requirePerm(user, P.DEAL_UPDATE);
    const b = parse(
      z.object({
        title: z.string().min(2).max(200),
        amount: z.number().min(0).nullable().optional(),
        currency: z.string().length(3).optional(),
        link_url: z.string().url().max(1000).nullable().optional(),
        file_id: z.string().uuid().nullable().optional(),
        valid_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        notes: z.string().max(5000).nullable().optional(),
      }),
      body,
    );
    const deal = await loadScoped<any>(this.db, user, 'deal', dealId);
    const id = uuid();
    return this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO proposals (id, deal_id, title, amount, currency, link_url, file_id, valid_until, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, dealId, b.title, b.amount ?? deal.amount, b.currency ?? deal.currency, b.link_url ?? null, b.file_id ?? null, b.valid_until ?? null, user.id],
      );
      await this.db.query('INSERT INTO proposal_versions (id, proposal_id, version_number, amount, link_url, file_id, notes, created_by) VALUES (?, ?, 1, ?, ?, ?, ?, ?)', [
        uuid(), id, b.amount ?? deal.amount, b.link_url ?? null, b.file_id ?? null, b.notes ?? null, user.id,
      ]);
      await this.events.audit(user, 'proposal', id, 'created', null, { ...b, deal_id: dealId });
      return this.db.one('SELECT * FROM proposals WHERE id = ?', [id]);
    });
  }

  async proposalAction(user: AuthUser, proposalId: string, body: any) {
    const b = parse(
      z.object({
        action: z.enum(['new_version', 'submit', 'approve', 'reject_internal', 'send', 'accepted', 'rejected', 'expired', 'withdrawn']),
        amount: z.number().min(0).nullable().optional(),
        link_url: z.string().url().max(1000).nullable().optional(),
        file_id: z.string().uuid().nullable().optional(),
        notes: z.string().max(5000).nullable().optional(),
        sent_at: z.coerce.date().optional(),
        follow_up_at: z.coerce.date().optional(),
        valid_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      }),
      body,
    );
    const p = await this.db.one<any>('SELECT * FROM proposals WHERE id = ?', [proposalId]);
    if (!p) throw notFound('Proposal');
    await loadScoped(this.db, user, 'deal', p.deal_id);
    const allowedFrom: Record<string, string[]> = {
      new_version: ['draft', 'pending_approval', 'approved', 'sent', 'rejected'],
      submit: ['draft'],
      approve: ['pending_approval', 'draft'],
      reject_internal: ['pending_approval'],
      send: ['approved', 'draft', 'sent'],
      accepted: ['sent'],
      rejected: ['sent'],
      expired: ['sent', 'approved'],
      withdrawn: ['draft', 'pending_approval', 'approved', 'sent'],
    };
    if (!allowedFrom[b.action].includes(p.status)) throw badRequest(`Cannot ${b.action} a proposal in status ${p.status}`);
    if (b.action === 'approve' || b.action === 'reject_internal') requirePerm(user, P.PROPOSAL_APPROVE);
    else requirePerm(user, P.DEAL_UPDATE);
    if (b.action === 'send' && p.status === 'draft') requirePerm(user, P.PROPOSAL_APPROVE); // self-approval only for approvers
    return this.db.tx(async () => {
      const sla = await this.settings.get('sla');
      switch (b.action) {
        case 'new_version': {
          const v = p.current_version + 1;
          await this.db.query('INSERT INTO proposal_versions (id, proposal_id, version_number, amount, link_url, file_id, notes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
            uuid(), proposalId, v, b.amount ?? p.amount, b.link_url ?? p.link_url, b.file_id ?? p.file_id, b.notes ?? null, user.id,
          ]);
          await this.db.query(
            `UPDATE proposals SET current_version = ?, amount = ?, link_url = ?, file_id = ?, status = 'draft', approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = ?`,
            [v, b.amount ?? p.amount, b.link_url ?? p.link_url, b.file_id ?? p.file_id, proposalId],
          );
          break;
        }
        case 'submit':
          await this.db.query(`UPDATE proposals SET status = 'pending_approval', updated_at = now() WHERE id = ?`, [proposalId]);
          break;
        case 'approve':
          await this.db.query(`UPDATE proposals SET status = 'approved', approved_by = ?, approved_at = now(), updated_at = now() WHERE id = ?`, [user.id, proposalId]);
          break;
        case 'reject_internal':
          await this.db.query(`UPDATE proposals SET status = 'draft', updated_at = now() WHERE id = ?`, [proposalId]);
          break;
        case 'send': {
          const sentAt = b.sent_at ?? new Date();
          const follow = b.follow_up_at ?? new Date(sentAt.getTime() + sla.proposal_followup_days * 86400000);
          await this.db.query(
            `UPDATE proposals SET status = 'sent', sent_at = ?, follow_up_at = ?, valid_until = COALESCE(?, valid_until),
               approved_by = COALESCE(approved_by, ?), approved_at = COALESCE(approved_at, now()), updated_at = now() WHERE id = ?`,
            [sentAt, follow, b.valid_until ?? null, user.id, proposalId],
          );
          await this.activities.insertActivity(user, {
            activity_type: 'proposal',
            direction: 'outbound',
            subject: `Proposal sent: ${p.title} (v${p.current_version})`,
            reference_type: 'deal',
            reference_id: p.deal_id,
            meta: { proposal_id: proposalId },
          });
          await syncLeadFromDeal(this.db, p.deal_id, p.amount);
          await this.events.emit(EVENTS.PROPOSAL_SENT, 'proposal', proposalId, { proposal_id: proposalId, deal_id: p.deal_id, follow_up_at: follow }, user);
          break;
        }
        default:
          await this.db.query(`UPDATE proposals SET status = ?, responded_at = CASE WHEN ? IN ('accepted','rejected') THEN now() ELSE responded_at END, updated_at = now() WHERE id = ?`, [
            b.action, b.action, proposalId,
          ]);
      }
      await this.events.audit(user, 'proposal', proposalId, b.action, { status: p.status }, b);
      await this.events.emit(EVENTS.PROPOSAL_STATUS_CHANGED, 'proposal', proposalId, { proposal_id: proposalId, deal_id: p.deal_id, action: b.action }, user);
      return {
        ...(await this.db.one('SELECT * FROM proposals WHERE id = ?', [proposalId])),
        versions: await this.db.query('SELECT * FROM proposal_versions WHERE proposal_id = ? ORDER BY version_number DESC', [proposalId]),
      };
    });
  }

  async proposalVersions(user: AuthUser, proposalId: string) {
    const p = await this.db.one<any>('SELECT * FROM proposals WHERE id = ?', [proposalId]);
    if (!p) throw notFound('Proposal');
    await loadScoped(this.db, user, 'deal', p.deal_id);
    return this.db.query('SELECT v.*, u.full_name AS created_by_name FROM proposal_versions v LEFT JOIN users u ON u.id = v.created_by WHERE proposal_id = ? ORDER BY version_number DESC', [proposalId]);
  }

  // ---------------------------------------------------------------- forecast
  async forecast(user: AuthUser, q: any) {
    requirePerm(user, P.DEAL_READ);
    const w = this.filter(user, { ...q, view: undefined });
    w.add(`d.outcome = 'open'`);
    const rows = await this.db.query<any>(
      `SELECT COALESCE(to_char(d.expected_close_at, 'YYYY-MM'), 'unscheduled') AS month, ds.name AS stage_name, ds.sort,
              count(*)::int AS deals, COALESCE(sum(d.amount), 0) AS amount, COALESCE(sum(COALESCE(d.amount, 0) * d.probability / 100.0), 0) AS weighted
         FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id WHERE ${w.sql}
        GROUP BY 1, 2, 3 ORDER BY 1, 3`,
      w.params,
    );
    const today = localDate(new Date(), user.timezone);
    const overdue = await this.db.one<any>(
      `SELECT count(*)::int AS deals, COALESCE(sum(d.amount), 0) AS amount FROM deals d WHERE ${w.sql} AND d.expected_close_at < ?::date`,
      [...w.params, today],
    );
    const months: Record<string, any> = {};
    for (const r of rows) {
      months[r.month] ??= { month: r.month, deals: 0, amount: 0, weighted: 0, by_stage: [] };
      months[r.month].deals += r.deals;
      months[r.month].amount += r.amount;
      months[r.month].weighted += r.weighted;
      months[r.month].by_stage.push({ stage_name: r.stage_name, deals: r.deals, amount: r.amount, weighted: r.weighted });
    }
    const fin = can(user, P.DEAL_FINANCIALS);
    const out = Object.values(months).map((m: any) => (fin ? m : { ...m, amount: null, weighted: null, by_stage: m.by_stage.map((s: any) => ({ ...s, amount: null, weighted: null })) }));
    return { months: out, overdue_close: fin ? overdue : { ...overdue, amount: null }, as_of: today, horizon_end: addDays(today, 180) };
  }
}

function toDateStr(d: any) {
  if (typeof d === 'string') return d.slice(0, 10);
  const dt = new Date(d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
