import { Injectable } from '@nestjs/common';
import { Db } from '../../db/db';
import { AuthUser, can } from '../../common/auth';
import { P } from '../../common/permissions';
import { scopeFilter } from '../../common/scope';
import { addDays, businessMinutesBetween, dateRangeUtc, localDate, median, percentile } from '../../common/util';
import { SettingsService } from '../../core/settings.service';
import { ActivitiesService } from '../activities/activities.service';
import { DealsService } from '../deals/deals.service';
import { ACTIVE_STATUSES, LeadsService } from '../leads/leads.service';

export interface DashFilters {
  from: string;
  to: string;
  owner_id?: string;
  team_id?: string;
  service_id?: string;
  source_id?: string;
}

@Injectable()
export class DashboardService {
  constructor(
    private db: Db,
    private leads: LeadsService,
    private deals: DealsService,
    private activities: ActivitiesService,
    private settings: SettingsService,
  ) {}

  normalize(user: AuthUser, q: any): DashFilters {
    const today = localDate(new Date(), user.timezone);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from ?? '') ? q.from : today.slice(0, 8) + '01';
    const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to ?? '') ? q.to : today;
    const f: DashFilters = { from, to };
    for (const k of ['owner_id', 'team_id', 'service_id', 'source_id'] as const) if (q[k]) f[k] = q[k];
    // An Executive's dashboard is always personal workload.
    if (user.scope === 'own') f.owner_id = user.id;
    return f;
  }

  private base(f: DashFilters) {
    const b: any = {};
    if (f.owner_id) b.owner_id = f.owner_id;
    if (f.team_id) b.team_id = f.team_id;
    if (f.service_id) b.service_id = f.service_id;
    if (f.source_id) b.source_id = f.source_id;
    return b;
  }

  private drill(path: string, query: Record<string, any>) {
    const qs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    return { path, query, href: `${path}${qs ? '?' + qs : ''}` };
  }

  async summary(user: AuthUser, q: any) {
    const f = this.normalize(user, q);
    const b = this.base(f);
    const fin = can(user, P.DEAL_FINANCIALS);
    const wh = await this.settings.workingHours();
    const sla = await this.settings.get('sla');
    const level = user.scope === 'all' ? 'company' : user.scope === 'team' ? 'team' : 'personal';
    const range = dateRangeUtc(f.from, f.to, user.timezone);
    const tiles: Record<string, any> = {};

    // ---------- Leads
    const newQ = { ...b, created_from: f.from, created_to: f.to };
    tiles.new_leads = { value: await this.leads.count(user, newQ), drill: this.drill('/leads', newQ) };
    const totalQ = { ...b, created_to: f.to };
    tiles.total_leads = { value: await this.leads.count(user, totalQ), drill: this.drill('/leads', totalQ) };
    const assignedQ = { ...b, active: '1', assigned: '1' };
    tiles.assigned_leads = { value: await this.leads.count(user, assignedQ), drill: this.drill('/leads', assignedQ) };
    const unassignedQ = { ...b, view: 'unassigned' };
    delete (unassignedQ as any).owner_id;
    const unassignedCount = level === 'personal' ? 0 : await this.leads.count(user, unassignedQ);
    let oldest: any[] = [];
    if (unassignedCount) {
      const w = this.leads.filter(user, unassignedQ);
      oldest = await this.db.query(
        `SELECT l.id, l.full_name, l.company_name, l.created_at, EXTRACT(EPOCH FROM (now() - l.created_at))::int / 60 AS age_minutes
           FROM leads l WHERE ${w.sql} ORDER BY l.created_at LIMIT 5`,
        w.params,
      );
    }
    tiles.unassigned_leads = {
      value: unassignedCount,
      alert: oldest.some((o) => o.age_minutes >= sla.unassigned_alert_minutes),
      oldest,
      drill: this.drill('/leads', unassignedQ),
    };
    const missingQ = { ...b, view: 'missing_next_action' };
    tiles.missing_next_action = { value: await this.leads.count(user, missingQ), drill: this.drill('/leads', missingQ) };

    // ---------- Lifecycle breakdown (current state of leads in scope)
    const lw = this.leads.filter(user, totalQ);
    tiles.lifecycle = {
      rows: await this.db.query(`SELECT l.lifecycle_status AS status, count(*)::int AS count FROM leads l WHERE ${lw.sql} GROUP BY 1 ORDER BY 2 DESC`, lw.params),
    };
    const legacy = await this.db.query<any>(`SELECT l.legacy_status AS status, count(*)::int AS count FROM leads l WHERE ${lw.sql} AND l.legacy_status IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, lw.params);
    if (legacy.length) tiles.legacy_status = { rows: legacy };

    // ---------- First response SLA (cohort: leads created in range)
    const nw = this.leads.filter(user, newQ);
    const cohort = await this.db.query<any>(`SELECT l.created_at, l.first_response_at, l.sla_due_at FROM leads l WHERE ${nw.sql}`, nw.params);
    const mins = cohort.filter((c) => c.first_response_at).map((c) => businessMinutesBetween(new Date(c.created_at), new Date(c.first_response_at), wh));
    const now = new Date();
    tiles.first_response = {
      median_minutes: median(mins),
      p90_minutes: percentile(mins, 90),
      responded: mins.length,
      pending: cohort.length - mins.length,
      within_sla: mins.filter((m) => m <= sla.first_response_minutes).length,
      breached_pending: cohort.filter((c) => !c.first_response_at && c.sla_due_at && new Date(c.sla_due_at) < now).length,
      sla_minutes: sla.first_response_minutes,
      business_hours: `${wh.start}-${wh.end} ${wh.timezone}`,
      drill: this.drill('/leads', { ...newQ, responded: '0' }),
    };

    // ---------- Overdue follow-ups
    const tq: any = { view: 'overdue' };
    if (f.owner_id) tq.owner_id = f.owner_id;
    if (f.team_id) tq.team_id = f.team_id;
    const tw = this.activities.taskFilter(user, tq);
    const byOwner = await this.db.query(
      `SELECT t.owner_id, u.full_name AS owner_name, count(*)::int AS count,
         count(*) FILTER (WHERE t.due_at >= now() - interval '1 day')::int AS age_0_1,
         count(*) FILTER (WHERE t.due_at < now() - interval '1 day' AND t.due_at >= now() - interval '7 days')::int AS age_2_7,
         count(*) FILTER (WHERE t.due_at < now() - interval '7 days')::int AS age_8_plus
       FROM tasks t LEFT JOIN users u ON u.id = t.owner_id WHERE ${tw.sql} GROUP BY 1, 2 ORDER BY 3 DESC`,
      tw.params,
    );
    tiles.overdue_followups = { value: byOwner.reduce((a: number, r: any) => a + r.count, 0), by_owner: byOwner, drill: this.drill('/tasks', tq) };

    // ---------- Activity summary (human sales activities only; edits are not activity)
    const actScope = this.activityScope(user, f);
    const acts = await this.db.query<any>(
      `SELECT a.activity_type, count(*)::int AS count FROM activities a
        WHERE a.is_sales_activity AND a.occurred_at >= ? AND a.occurred_at < ? AND (${actScope.sql}) GROUP BY 1 ORDER BY 2 DESC`,
      [range.start, range.end, ...actScope.params],
    );
    const doneQ = { ...tq, view: undefined, status: 'done', completed_from: f.from, completed_to: f.to };
    tiles.activity_summary = { by_type: acts, tasks_completed: await this.activities.countTasks(user, doneQ), drill: this.drill('/tasks', doneQ) };

    // ---------- Pipeline by stage (raw + weighted)
    const openQ = { ...b, view: 'open' };
    const dw = this.deals.filter(user, openQ);
    const stages = await this.db.query<any>(
      `SELECT ds.id AS stage_id, ds.name AS stage_name, ds.sort, count(d.id)::int AS count, COALESCE(sum(d.amount), 0) AS amount,
              COALESCE(sum(COALESCE(d.amount, 0) * d.probability / 100.0), 0) AS weighted
         FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id WHERE ${dw.sql} GROUP BY 1, 2, 3 ORDER BY 3`,
      dw.params,
    );
    tiles.pipeline_by_stage = {
      rows: stages.map((s) => ({ ...s, amount: fin ? s.amount : null, weighted: fin ? s.weighted : null, drill: this.drill('/deals', { ...openQ, stage_id: s.stage_id }) })),
      total_count: stages.reduce((a, s) => a + s.count, 0),
      total_amount: fin ? stages.reduce((a, s) => a + s.amount, 0) : null,
      total_weighted: fin ? stages.reduce((a, s) => a + s.weighted, 0) : null,
      drill: this.drill('/deals', openQ),
    };

    // ---------- Expected closures (next 6 months) + overdue
    const today = localDate(new Date(), user.timezone);
    const months = await this.db.query<any>(
      `SELECT to_char(d.expected_close_at, 'YYYY-MM') AS month, count(*)::int AS count, COALESCE(sum(d.amount), 0) AS amount,
              COALESCE(sum(COALESCE(d.amount, 0) * d.probability / 100.0), 0) AS weighted
         FROM deals d WHERE ${dw.sql} AND d.expected_close_at >= ?::date AND d.expected_close_at < ?::date GROUP BY 1 ORDER BY 1`,
      [...dw.params, today.slice(0, 8) + '01', addDays(today.slice(0, 8) + '01', 186)],
    );
    const overdueQ = { ...b, view: 'close_overdue' };
    tiles.expected_closures = {
      months: months.map((m) => ({ ...m, amount: fin ? m.amount : null, weighted: fin ? m.weighted : null, drill: this.drill('/deals', { ...openQ, expected_month: m.month }) })),
      overdue: { count: await this.deals.count(user, overdueQ), drill: this.drill('/deals', overdueQ) },
    };

    // ---------- Won deals & revenue
    const wonQ = { ...b, outcome: 'won', closed_from: f.from, closed_to: f.to };
    const ww = this.deals.filter(user, wonQ);
    const won = await this.db.one<any>(`SELECT count(*)::int AS count, COALESCE(sum(d.final_value), 0) AS booked FROM deals d WHERE ${ww.sql}`, ww.params);
    tiles.won_deals = { count: won.count, booked_value: fin ? won.booked : null, drill: this.drill('/deals', wonQ) };
    if (can(user, P.REVENUE_READ)) tiles.revenue = await this.revenue(user, f, b);

    // ---------- Team scorecard
    if (level !== 'personal' || q.include_scorecard) tiles.team_scorecard = { rows: await this.scorecard(user, f) };
    else tiles.my_scorecard = { rows: await this.scorecard(user, f) };

    return { level, filters: f, generated_at: new Date().toISOString(), timezone: user.timezone, tiles };
  }

  /** Activities visible within dashboard scope (by actor/owner of referenced record). */
  activityScope(user: AuthUser, f: DashFilters) {
    const parts: string[] = [];
    const params: any[] = [];
    if (user.scope !== 'all') {
      const ids = user.scope === 'team' ? user.visibleOwnerIds : [user.id];
      parts.push('a.actor_id = ANY(?::uuid[])');
      params.push(ids);
    }
    if (f.owner_id) parts.push('a.actor_id = ?') && params.push(f.owner_id);
    if (f.team_id) parts.push('a.actor_id IN (SELECT user_id FROM team_memberships WHERE team_id = ? AND ended_at IS NULL)') && params.push(f.team_id);
    return { sql: parts.length ? parts.join(' AND ') : 'TRUE', params };
  }

  async revenue(user: AuthUser, f: DashFilters, b: any) {
    const wonQ = { ...b, outcome: 'won', closed_from: f.from, closed_to: f.to };
    const ww = this.deals.filter(user, wonQ);
    const booked = await this.db.one<any>(`SELECT COALESCE(sum(d.final_value), 0) AS v FROM deals d WHERE ${ww.sql}`, ww.params);
    const ds = scopeFilter(user, 'deal', 'd');
    const refs = await this.db.query<any>(
      `SELECT r.doc_type, r.verification_status, COALESCE(sum(r.amount), 0) AS amount, count(*)::int AS docs
         FROM external_revenue_references r LEFT JOIN deals d ON d.id = r.deal_id
        WHERE r.doc_date >= ?::date AND r.doc_date <= ?::date
          AND (r.deal_id IS NULL AND ? OR (${ds.sql}))
          ${b.owner_id ? 'AND d.owner_id = ?' : ''}
        GROUP BY 1, 2`,
      [f.from, f.to, user.scope === 'all', ...ds.params, ...(b.owner_id ? [b.owner_id] : [])],
    );
    const pick = (type: string, status: string) => refs.filter((r) => r.doc_type === type && r.verification_status === status).reduce((a, r) => a + r.amount, 0);
    const connector = await this.db.one<any>(`SELECT id, name, last_sync_at, status FROM integration_connections WHERE kind = 'accounting' AND status = 'active' ORDER BY created_at LIMIT 1`);
    return {
      booked: booked.v,
      invoiced_verified: pick('invoice', 'verified') - pick('credit_note', 'verified'),
      invoiced_manual: pick('invoice', 'manual') - pick('credit_note', 'manual'),
      collected_verified: pick('payment', 'verified'),
      collected_manual: pick('payment', 'manual'),
      // Sandbox / unverifiable connector documents: reported, but never counted as verified.
      invoiced_unverified: pick('invoice', 'unverified') - pick('credit_note', 'unverified'),
      collected_unverified: pick('payment', 'unverified'),
      connector: connector ? { name: connector.name, last_sync_at: connector.last_sync_at } : null,
      note: connector ? null : 'No accounting connector enabled: invoiced/collected figures are manual entries and unverified.',
    };
  }

  /** Per-user performance vs targets for the period. */
  async scorecard(user: AuthUser, f: DashFilters) {
    let users: any[];
    if (user.scope === 'own' || f.owner_id) users = await this.db.query('SELECT id, full_name FROM users WHERE id = ?', [f.owner_id ?? user.id]);
    else if (f.team_id) users = await this.db.query(`SELECT u.id, u.full_name FROM users u JOIN team_memberships m ON m.user_id = u.id AND m.ended_at IS NULL WHERE m.team_id = ? AND u.active ORDER BY u.full_name`, [f.team_id]);
    else if (user.scope === 'team') users = await this.db.query('SELECT id, full_name FROM users WHERE id = ANY(?::uuid[]) AND active ORDER BY full_name', [user.visibleOwnerIds]);
    else users = await this.db.query(`SELECT id, full_name FROM users WHERE active AND NOT is_service AND (is_sales OR id IN (SELECT DISTINCT owner_id FROM leads WHERE owner_id IS NOT NULL)) ORDER BY full_name`);
    if (!users.length) return [];
    const ids = users.map((u) => u.id);
    const range = dateRangeUtc(f.from, f.to, user.timezone);
    const wh = await this.settings.workingHours();
    const fin = can(user, P.DEAL_FINANCIALS);
    const q = async (sql: string, params: any[]) => {
      const rows = await this.db.query<any>(sql, params);
      return new Map(rows.map((r) => [r.uid, r]));
    };
    const svc = f.service_id ? ' AND l.service_category_id = ?' : '';
    const svcP = f.service_id ? [f.service_id] : [];
    const [assigned, handled, meetings, proposals, wins, converted, targets, responses] = await Promise.all([
      q(`SELECT l.owner_id AS uid, count(*)::int AS v FROM leads l WHERE l.owner_id = ANY(?::uuid[]) AND l.created_at >= ? AND l.created_at < ? AND l.merged_into_id IS NULL${svc} GROUP BY 1`, [ids, range.start, range.end, ...svcP]),
      q(`SELECT a.actor_id AS uid, count(DISTINCT a.reference_id)::int AS v FROM activities a WHERE a.reference_type = 'lead' AND a.is_sales_activity AND a.actor_id = ANY(?::uuid[]) AND a.occurred_at >= ? AND a.occurred_at < ? GROUP BY 1`, [ids, range.start, range.end]),
      q(`SELECT a.actor_id AS uid, count(*)::int AS v FROM activities a WHERE a.activity_type = 'meeting' AND a.actor_id = ANY(?::uuid[]) AND a.occurred_at >= ? AND a.occurred_at < ? GROUP BY 1`, [ids, range.start, range.end]),
      q(`SELECT d.owner_id AS uid, count(*)::int AS v FROM proposals p JOIN deals d ON d.id = p.deal_id WHERE d.owner_id = ANY(?::uuid[]) AND p.sent_at >= ? AND p.sent_at < ? GROUP BY 1`, [ids, range.start, range.end]),
      q(`SELECT d.owner_id AS uid, count(*)::int AS v, COALESCE(sum(d.final_value), 0) AS amt FROM deals d WHERE d.outcome = 'won' AND d.owner_id = ANY(?::uuid[]) AND d.closed_at >= ? AND d.closed_at < ? GROUP BY 1`, [ids, range.start, range.end]),
      q(`SELECT l.owner_id AS uid, count(*)::int AS v FROM leads l WHERE l.owner_id = ANY(?::uuid[]) AND l.created_at >= ? AND l.created_at < ? AND l.converted_deal_id IS NOT NULL${svc} GROUP BY 1`, [ids, range.start, range.end, ...svcP]),
      this.db.query<any>(`SELECT user_id, metric, sum(target_value) AS v FROM sales_targets WHERE active AND user_id = ANY(?::uuid[]) AND period_start <= ?::date AND period_end >= ?::date GROUP BY 1, 2`, [ids, f.to, f.from]),
      this.db.query<any>(`SELECT l.owner_id, l.created_at, l.first_response_at FROM leads l WHERE l.owner_id = ANY(?::uuid[]) AND l.created_at >= ? AND l.created_at < ? AND l.first_response_at IS NOT NULL`, [ids, range.start, range.end]),
    ]);
    const closed = await q(
      `SELECT d.owner_id AS uid, count(*) FILTER (WHERE d.outcome = 'won')::int AS won, count(*)::int AS v FROM deals d WHERE d.outcome IN ('won','lost') AND d.owner_id = ANY(?::uuid[]) AND d.closed_at >= ? AND d.closed_at < ? GROUP BY 1`,
      [ids, range.start, range.end],
    );
    return users.map((u) => {
      const t = (m: string) => targets.find((x: any) => x.user_id === u.id && x.metric === m)?.v ?? null;
      const resp = responses.filter((r: any) => r.owner_id === u.id).map((r: any) => businessMinutesBetween(new Date(r.created_at), new Date(r.first_response_at), wh));
      const a = assigned.get(u.id)?.v ?? 0;
      const c = closed.get(u.id);
      return {
        user_id: u.id,
        full_name: u.full_name,
        leads_assigned: a,
        leads_handled: handled.get(u.id)?.v ?? 0,
        response_median_minutes: median(resp),
        meetings: meetings.get(u.id)?.v ?? 0,
        proposals_sent: proposals.get(u.id)?.v ?? 0,
        wins: wins.get(u.id)?.v ?? 0,
        revenue_booked: fin ? wins.get(u.id)?.amt ?? 0 : null,
        lead_to_deal_rate: a ? (converted.get(u.id)?.v ?? 0) / a : null,
        win_rate: c?.v ? c.won / c.v : null,
        targets: {
          new_leads: t('new_leads'),
          leads_handled: t('leads_handled'),
          meetings: t('meetings'),
          proposals: t('proposals'),
          wins: t('wins'),
          revenue: fin ? t('revenue') : null,
        },
        drill: this.drill('/leads', { owner_id: u.id, created_from: f.from, created_to: f.to }),
      };
    });
  }
}
