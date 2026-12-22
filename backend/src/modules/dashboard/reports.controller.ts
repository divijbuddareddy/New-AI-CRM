import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm, can } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, forbidden, parse } from '../../common/http';
import { scopeFilter } from '../../common/scope';
import { dateRangeUtc, uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { DealsService } from '../deals/deals.service';
import { LeadsService } from '../leads/leads.service';
import { DashboardService } from './dashboard.service';

@ApiTags('dashboard')
@Controller()
export class DashboardController {
  constructor(private dash: DashboardService) {}

  @Get('dashboard/summary')
  @RequirePerm(P.DASHBOARD)
  summary(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.dash.summary(u, q);
  }
}

@ApiTags('reports')
@Controller('reports')
export class ReportsController {
  constructor(private db: Db, private dash: DashboardService, private leads: LeadsService, private deals: DealsService) {}

  private dim(d: string | undefined) {
    const dims: Record<string, { sel: string; join: string }> = {
      source: { sel: `COALESCE(s.name, 'Unknown')`, join: 'LEFT JOIN lead_sources s ON s.id = l.source_id' },
      service: { sel: `COALESCE(sc.name, 'Unspecified')`, join: 'LEFT JOIN service_categories sc ON sc.id = l.service_category_id' },
      owner: { sel: `COALESCE(u.full_name, 'Unassigned')`, join: 'LEFT JOIN users u ON u.id = l.owner_id' },
      campaign: { sel: `COALESCE(c.name, 'None')`, join: 'LEFT JOIN campaigns c ON c.id = l.campaign_id' },
      month: { sel: `to_char(l.created_at, 'YYYY-MM')`, join: '' },
    };
    return dims[d ?? 'source'] ?? dims.source;
  }

  /** Which channels produce qualified leads and won deals? (lead cohort created in range) */
  @Get('source-performance')
  @RequirePerm(P.REPORT_READ)
  async sourcePerformance(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    const w = this.leads.filter(u, { ...q, created_from: f.from, created_to: f.to });
    const d = this.dim(q.dimension ?? 'source');
    const fin = can(u, P.DEAL_FINANCIALS);
    const rows = await this.db.query<any>(
      `SELECT ${d.sel} AS label, count(*)::int AS leads,
          count(*) FILTER (WHERE l.first_response_at IS NOT NULL)::int AS contacted,
          count(*) FILTER (WHERE l.lifecycle_status IN ('qualified','converted'))::int AS qualified,
          count(*) FILTER (WHERE l.lifecycle_status = 'disqualified')::int AS disqualified,
          count(DISTINCT dl.id)::int AS deals,
          count(DISTINCT dl.id) FILTER (WHERE dl.outcome = 'won')::int AS won,
          COALESCE(sum(dl.final_value) FILTER (WHERE dl.outcome = 'won'), 0) AS won_value
        FROM leads l ${d.join} LEFT JOIN deals dl ON dl.lead_id = l.id
       WHERE ${w.sql} GROUP BY 1 ORDER BY 2 DESC`,
      w.params,
    );
    return {
      filters: f,
      rows: rows.map((r) => ({ ...r, qualified_rate: r.leads ? r.qualified / r.leads : null, lead_to_deal: r.leads ? r.deals / r.leads : null, won_value: fin ? r.won_value : null })),
    };
  }

  @Get('salesperson-scorecard')
  @RequirePerm(P.REPORT_READ)
  async scorecard(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    return { filters: f, rows: await this.dash.scorecard(u, f) };
  }

  /** Which deals are stalled and where? */
  @Get('pipeline-ageing')
  @RequirePerm(P.REPORT_READ)
  async ageing(@CurrentUser() u: AuthUser, @Query() q: any) {
    const w = this.deals.filter(u, { ...q, view: 'open' });
    const rows = await this.db.query<any>(
      `SELECT ds.name AS stage_name, ds.sort,
         count(*) FILTER (WHERE now() - d.stage_entered_at <= interval '7 days')::int AS d0_7,
         count(*) FILTER (WHERE now() - d.stage_entered_at > interval '7 days' AND now() - d.stage_entered_at <= interval '14 days')::int AS d8_14,
         count(*) FILTER (WHERE now() - d.stage_entered_at > interval '14 days' AND now() - d.stage_entered_at <= interval '30 days')::int AS d15_30,
         count(*) FILTER (WHERE now() - d.stage_entered_at > interval '30 days' AND now() - d.stage_entered_at <= interval '60 days')::int AS d31_60,
         count(*) FILTER (WHERE now() - d.stage_entered_at > interval '60 days')::int AS d60_plus,
         round(avg(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400)::numeric, 1) AS avg_days
       FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id WHERE ${w.sql} GROUP BY 1, 2 ORDER BY 2`,
      w.params,
    );
    const stalled = await this.db.query(
      `SELECT d.id, d.title, ds.name AS stage_name, u.full_name AS owner_name, EXTRACT(EPOCH FROM (now() - d.stage_entered_at))::int / 86400 AS days_in_stage, d.next_action_at
         FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id LEFT JOIN users u ON u.id = d.owner_id
        WHERE ${w.sql} AND d.stage_entered_at < now() - interval '30 days' ORDER BY d.stage_entered_at LIMIT 50`,
      w.params,
    );
    return { rows, stalled };
  }

  /** Are active leads receiving the next planned action? Coverage + on-time completion. */
  @Get('follow-up-compliance')
  @RequirePerm(P.REPORT_READ)
  async compliance(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    const r = dateRangeUtc(f.from, f.to, u.timezone);
    const w = this.leads.filter(u, { ...q, view: 'active' });
    const coverage = await this.db.query<any>(
      `SELECT COALESCE(u.full_name, 'Unassigned') AS owner_name, l.owner_id, count(*)::int AS active_leads,
          count(*) FILTER (WHERE l.next_action_at IS NOT NULL OR COALESCE(l.next_action_exception, '') <> '')::int AS with_next_action,
          count(*) FILTER (WHERE l.next_action_at < now())::int AS overdue
         FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${w.sql} GROUP BY 1, 2 ORDER BY 3 DESC`,
      w.params,
    );
    const ts = scopeFilter(u, 'task', 't');
    const onTime = await this.db.query<any>(
      `SELECT COALESCE(u.full_name, 'Unassigned') AS owner_name, t.owner_id, count(*)::int AS due,
          count(*) FILTER (WHERE t.status = 'done' AND t.completed_at <= t.due_at)::int AS on_time,
          count(*) FILTER (WHERE t.status = 'done' AND t.completed_at > t.due_at)::int AS late,
          count(*) FILTER (WHERE t.status = 'open')::int AS still_open
         FROM tasks t LEFT JOIN users u ON u.id = t.owner_id
        WHERE t.due_at >= ? AND t.due_at < ? AND t.due_at < now() AND t.status <> 'cancelled' AND (${ts.sql}) ${f.owner_id ? 'AND t.owner_id = ?' : ''}
        GROUP BY 1, 2 ORDER BY 3 DESC`,
      [r.start, r.end, ...ts.params, ...(f.owner_id ? [f.owner_id] : [])],
    );
    return {
      filters: f,
      coverage: coverage.map((c) => ({ ...c, coverage_rate: c.active_leads ? c.with_next_action / c.active_leads : null })),
      on_time: onTime.map((o) => ({ ...o, on_time_rate: o.due ? o.on_time / o.due : null })),
    };
  }

  /** Where do prospects drop out? Same cohort throughout (leads created in range). */
  @Get('conversion-funnel')
  @RequirePerm(P.REPORT_READ)
  async funnel(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    const w = this.leads.filter(u, { ...q, created_from: f.from, created_to: f.to });
    const d = this.dim(q.dimension);
    const grouped = !!q.dimension;
    const rows = await this.db.query<any>(
      `SELECT ${grouped ? d.sel : `'All'`} AS label, count(*)::int AS leads,
          count(*) FILTER (WHERE l.first_response_at IS NOT NULL)::int AS contacted,
          count(*) FILTER (WHERE l.lifecycle_status IN ('connected','qualified','converted') OR l.converted_deal_id IS NOT NULL)::int AS connected,
          count(*) FILTER (WHERE l.lifecycle_status IN ('qualified','converted'))::int AS qualified,
          count(*) FILTER (WHERE l.converted_deal_id IS NOT NULL)::int AS deals,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM proposals p JOIN deals x ON x.id = p.deal_id WHERE x.lead_id = l.id AND p.sent_at IS NOT NULL))::int AS proposals,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM deals x WHERE x.lead_id = l.id AND x.outcome = 'won'))::int AS won
        FROM leads l ${grouped ? d.join : ''} WHERE ${w.sql} GROUP BY 1 ORDER BY 2 DESC`,
      w.params,
    );
    return { filters: f, stages: ['leads', 'contacted', 'connected', 'qualified', 'deals', 'proposals', 'won'], rows };
  }

  /** Why are deals won or lost? Win rate = Won / (Won + Lost) closed in period. */
  @Get('win-loss')
  @RequirePerm(P.REPORT_READ)
  async winLoss(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    const w = this.deals.filter(u, { ...q, outcome: 'won,lost', closed_from: f.from, closed_to: f.to });
    const fin = can(u, P.DEAL_FINANCIALS);
    const totals = await this.db.one<any>(
      `SELECT count(*) FILTER (WHERE d.outcome = 'won')::int AS won, count(*) FILTER (WHERE d.outcome = 'lost')::int AS lost,
              COALESCE(sum(d.final_value) FILTER (WHERE d.outcome = 'won'), 0) AS won_value, COALESCE(sum(d.amount) FILTER (WHERE d.outcome = 'lost'), 0) AS lost_value,
              avg(d.final_value) FILTER (WHERE d.outcome = 'won') AS avg_deal_size
         FROM deals d WHERE ${w.sql}`,
      w.params,
    );
    const reasons = await this.db.query(`SELECT COALESCE(d.loss_reason, 'Unspecified') AS reason, count(*)::int AS count, COALESCE(sum(d.amount),0) AS value FROM deals d WHERE ${w.sql} AND d.outcome = 'lost' GROUP BY 1 ORDER BY 2 DESC`, w.params);
    const competitors = await this.db.query(`SELECT d.competitor, count(*)::int AS count FROM deals d WHERE ${w.sql} AND d.outcome = 'lost' AND d.competitor IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, w.params);
    const byService = await this.db.query<any>(
      `SELECT COALESCE(sc.name, 'Unspecified') AS service, count(*) FILTER (WHERE d.outcome = 'won')::int AS won, count(*) FILTER (WHERE d.outcome = 'lost')::int AS lost
         FROM deals d LEFT JOIN service_categories sc ON sc.id = d.service_category_id WHERE ${w.sql} GROUP BY 1 ORDER BY 2 DESC`,
      w.params,
    );
    const bySource = await this.db.query<any>(
      `SELECT COALESCE(s.name, 'No source') AS source, count(*) FILTER (WHERE d.outcome = 'won')::int AS won, count(*) FILTER (WHERE d.outcome = 'lost')::int AS lost
         FROM deals d LEFT JOIN leads l ON l.id = d.lead_id LEFT JOIN lead_sources s ON s.id = l.source_id WHERE ${w.sql} GROUP BY 1 ORDER BY 2 DESC`,
      w.params,
    );
    const rate = (x: any) => (x.won + x.lost ? x.won / (x.won + x.lost) : null);
    return {
      filters: f,
      totals: { ...totals, win_rate: rate(totals), won_value: fin ? totals.won_value : null, lost_value: fin ? totals.lost_value : null, avg_deal_size: fin ? totals.avg_deal_size : null },
      loss_reasons: reasons.map((r: any) => ({ ...r, value: fin ? r.value : null })),
      competitors,
      by_service: byService.map((r) => ({ ...r, win_rate: rate(r) })),
      by_source: bySource.map((r) => ({ ...r, win_rate: rate(r) })),
    };
  }

  @Get('forecast')
  @RequirePerm(P.REPORT_READ)
  forecast(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.deals.forecast(u, q);
  }

  /** What is booked, invoiced and collected per won deal? */
  @Get('revenue-reconciliation')
  @RequirePerm(P.REVENUE_READ)
  async revenueReconciliation(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    const w = this.deals.filter(u, { ...q, outcome: 'won', closed_from: f.from, closed_to: f.to });
    const rows = await this.db.query<any>(
      `SELECT d.id, d.title, d.currency, d.final_value AS booked, d.closed_at, o.company_name, u.full_name AS owner_name,
         COALESCE((SELECT sum(amount) FROM external_revenue_references r WHERE r.deal_id = d.id AND r.doc_type = 'quotation'), 0) AS quoted,
         COALESCE((SELECT sum(amount) FROM external_revenue_references r WHERE r.deal_id = d.id AND r.doc_type = 'sales_order'), 0) AS ordered,
         COALESCE((SELECT sum(CASE WHEN doc_type = 'credit_note' THEN -amount ELSE amount END) FROM external_revenue_references r WHERE r.deal_id = d.id AND r.doc_type IN ('invoice','credit_note')), 0) AS invoiced,
         COALESCE((SELECT sum(amount) FROM external_revenue_references r WHERE r.deal_id = d.id AND r.doc_type = 'payment'), 0) AS collected,
         (SELECT bool_and(verification_status = 'verified') FROM external_revenue_references r WHERE r.deal_id = d.id) AS all_verified,
         (SELECT count(*)::int FROM external_revenue_references r WHERE r.deal_id = d.id) AS docs,
         (SELECT max(last_synced_at) FROM external_revenue_references r WHERE r.deal_id = d.id) AS last_synced_at
       FROM deals d LEFT JOIN organizations o ON o.id = d.organization_id LEFT JOIN users u ON u.id = d.owner_id
      WHERE ${w.sql} ORDER BY d.closed_at DESC`,
      w.params,
    );
    return {
      filters: f,
      rows: rows.map((r) => ({
        ...r,
        to_invoice: r.booked - r.invoiced,
        outstanding: r.invoiced - r.collected,
        verification: r.docs === 0 ? 'no_records' : r.all_verified ? 'verified' : 'contains_manual_or_unverified',
      })),
    };
  }

  /** Which activities advance opportunities rather than just increase activity counts? */
  @Get('activity-quality')
  @RequirePerm(P.REPORT_READ)
  async activityQuality(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    const r = dateRangeUtc(f.from, f.to, u.timezone);
    const s = this.dash.activityScope(u, f);
    const rows = await this.db.query<any>(
      `SELECT a.activity_type, COALESCE(a.outcome, '-') AS outcome, count(*)::int AS count,
          count(*) FILTER (WHERE
            (a.reference_type = 'lead' AND EXISTS (SELECT 1 FROM activities x WHERE x.reference_type = 'lead' AND x.reference_id = a.reference_id AND x.activity_type = 'status_change'
               AND x.occurred_at > a.occurred_at AND x.occurred_at <= a.occurred_at + interval '14 days' AND (x.subject LIKE '%-> connected' OR x.subject LIKE '%-> qualified' OR x.subject = 'Converted to deal')))
            OR (a.reference_type = 'deal' AND EXISTS (SELECT 1 FROM deal_stage_history h JOIN deal_stages ts ON ts.id = h.to_stage_id LEFT JOIN deal_stages fs ON fs.id = h.from_stage_id
               WHERE h.deal_id = a.reference_id AND h.changed_at > a.occurred_at AND h.changed_at <= a.occurred_at + interval '14 days' AND (fs.sort IS NULL OR ts.sort > fs.sort) AND NOT ts.is_lost))
          )::int AS advanced
        FROM activities a WHERE a.is_sales_activity AND a.occurred_at >= ? AND a.occurred_at < ? AND (${s.sql})
       GROUP BY 1, 2 ORDER BY 3 DESC`,
      [r.start, r.end, ...s.params],
    );
    return { filters: f, window_days: 14, rows: rows.map((x) => ({ ...x, advance_rate: x.count ? x.advanced / x.count : null })) };
  }
}

@ApiTags('targets')
@Controller('targets')
export class TargetsController {
  constructor(private db: Db, private events: EventsService, private dash: DashboardService) {}

  @Get()
  @RequirePerm(P.DASHBOARD)
  async list(@CurrentUser() u: AuthUser, @Query() q: any) {
    const params: any[] = [];
    let where = 'active';
    if (u.scope === 'own') (where += ' AND user_id = ?') && params.push(u.id);
    else if (u.scope === 'team') (where += ' AND (user_id = ANY(?::uuid[]) OR team_id = ANY(?::uuid[]))') && params.push(u.visibleOwnerIds, u.managedTeamIds);
    if (q.period_start) (where += ' AND period_start >= ?::date') && params.push(q.period_start);
    const rows = await this.db.query<any>(
      `SELECT t.*, u.full_name AS user_name, tm.name AS team_name FROM sales_targets t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN teams tm ON tm.id = t.team_id
        WHERE ${where.replace(/\b(active|user_id|team_id|period_start)\b/g, 't.$1')} ORDER BY t.period_start DESC, u.full_name`,
      params,
    );
    return can(u, P.DEAL_FINANCIALS) ? rows : rows.map((r) => (r.metric === 'revenue' ? { ...r, target_value: null } : r));
  }

  @Post()
  @RequirePerm(P.TARGET_MANAGE)
  async upsert(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(
      z.object({
        period_type: z.enum(['month', 'quarter']),
        period_start: z.string().regex(/^\d{4}-\d{2}-01$/),
        user_id: z.string().uuid().nullable().optional(),
        team_id: z.string().uuid().nullable().optional(),
        metric: z.enum(['new_leads', 'leads_handled', 'meetings', 'proposals', 'wins', 'revenue']),
        target_value: z.number().min(0),
        currency: z.string().length(3).nullable().optional(),
      }),
      body,
    );
    if (!b.user_id && !b.team_id) throw badRequest('Provide user_id or team_id');
    if (u.scope === 'team' && b.user_id && !u.visibleOwnerIds.includes(b.user_id)) throw forbidden('User is not in your team');
    const [y, m] = b.period_start.split('-').map(Number);
    const months = b.period_type === 'quarter' ? 3 : 1;
    const end = new Date(Date.UTC(y, m - 1 + months, 0)).toISOString().slice(0, 10);
    const existing = await this.db.one<any>(
      `SELECT id FROM sales_targets WHERE active AND period_start = ?::date AND period_type = ? AND metric = ? AND COALESCE(user_id::text,'') = COALESCE(?::text,'') AND COALESCE(team_id::text,'') = COALESCE(?::text,'')`,
      [b.period_start, b.period_type, b.metric, b.user_id ?? null, b.team_id ?? null],
    );
    const id = existing?.id ?? uuid();
    await this.db.tx(async () => {
      if (existing) await this.db.query('UPDATE sales_targets SET target_value = ?, currency = ? WHERE id = ?', [b.target_value, b.currency ?? null, id]);
      else
        await this.db.query(
          'INSERT INTO sales_targets (id, period_type, period_start, period_end, user_id, team_id, metric, target_value, currency, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [id, b.period_type, b.period_start, end, b.user_id ?? null, b.team_id ?? null, b.metric, b.target_value, b.currency ?? null, u.id],
        );
      await this.events.audit(u, 'sales_target', id, existing ? 'updated' : 'created', null, b);
    });
    return this.db.one('SELECT * FROM sales_targets WHERE id = ?', [id]);
  }

  @Delete(':id')
  @RequirePerm(P.TARGET_MANAGE)
  async remove(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query('UPDATE sales_targets SET active = FALSE WHERE id = ?', [id]);
    await this.events.audit(u, 'sales_target', id, 'deactivated');
    return { ok: true };
  }

  /** Actuals vs targets for a period. */
  @Get('progress')
  @RequirePerm(P.DASHBOARD)
  async progress(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dash.normalize(u, q);
    return { filters: f, rows: await this.dash.scorecard(u, f) };
  }
}
