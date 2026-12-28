import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, can, requirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, conflict, forbidden, notFound, parse, unprocessable } from '../../common/http';
import { Where, assertCanSeeOwner, loadScoped, scopeFilter } from '../../common/scope';
import { addBusinessMinutes, dateRangeUtc, localDate, normalizeEmail, normalizeOrg, normalizePhone, uuid } from '../../common/util';
import { EVENTS, EventsService, diff } from '../../core/events.service';
import { SettingsService } from '../../core/settings.service';
import { ActivitiesService } from '../activities/activities.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CAMPAIGN_SOURCES, OPEN_PIPELINE_STAGES, advanceLeadStage, reopenedStage, setLeadStage, syncLeadFromDeal } from '../sales/pipeline';

export const ACTIVE_STATUSES = ['new', 'attempting_contact', 'connected', 'qualified', 'nurture'];
export const LIFECYCLE = ['new', 'attempting_contact', 'connected', 'qualified', 'nurture', 'disqualified', 'converted'] as const;

/** Allowed lifecycle transitions (Converted only via the convert operation). */
const TRANSITIONS: Record<string, string[]> = {
  new: ['attempting_contact', 'connected', 'qualified', 'nurture', 'disqualified'],
  attempting_contact: ['connected', 'qualified', 'nurture', 'disqualified'],
  connected: ['attempting_contact', 'qualified', 'nurture', 'disqualified'],
  qualified: ['connected', 'nurture', 'disqualified'],
  nurture: ['attempting_contact', 'connected', 'qualified', 'disqualified'],
  disqualified: ['attempting_contact', 'connected', 'nurture'], // reopen requires lead.reopen
  converted: [],
};

const qualificationSchema = z
  .object({
    problem: z.string().max(5000).nullable().optional(),
    urgency: z.string().max(200).nullable().optional(),
    budget_range: z.string().max(200).nullable().optional(),
    decision_maker: z.string().max(200).nullable().optional(),
    timeline: z.string().max(200).nullable().optional(),
  })
  .catchall(z.any());

export const leadInput = z.object({
  full_name: z.string().trim().min(2).max(160),
  email: z.string().trim().max(200).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  company_name: z.string().trim().max(200).nullable().optional(),
  designation: z.string().trim().max(120).nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  source_id: z.string().uuid().nullable().optional(),
  campaign_id: z.string().uuid().nullable().optional(),
  campaign_source: z.enum(CAMPAIGN_SOURCES).nullable().optional(),
  source_detail: z.string().max(300).nullable().optional(),
  channel: z.string().max(40).nullable().optional(),
  service_category_id: z.string().uuid().nullable().optional(),
  secondary_service_id: z.string().uuid().nullable().optional(),
  owner_id: z.string().uuid().nullable().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  rating: z.number().int().min(0).max(100).nullable().optional(),
  region: z.string().max(120).nullable().optional(),
  consent_status: z.enum(['unknown', 'opt_in', 'opt_out']).optional(),
  message: z.string().max(10000).nullable().optional(),
  qualification: qualificationSchema.optional(),
  tag_ids: z.array(z.string().uuid()).optional(),
  confirm_not_duplicate: z.boolean().optional(),
});
export type LeadInput = z.infer<typeof leadInput>;

const UPDATABLE = [
  'full_name', 'email', 'phone', 'company_name', 'designation', 'organization_id', 'source_id', 'campaign_id', 'source_detail', 'channel',
  'service_category_id', 'secondary_service_id', 'priority', 'rating', 'region', 'consent_status', 'message', 'qualification', 'next_action_exception',
];

@Injectable()
export class LeadsService {
  constructor(
    private db: Db,
    private events: EventsService,
    private settings: SettingsService,
    private activities: ActivitiesService,
    private notifications: NotificationsService,
  ) {}

  // ================================================================ queries
  /** Single filter builder shared by list, export, dashboards and drill-downs (AT-009). */
  filter(user: AuthUser, q: any): Where {
    const w = new Where().add('l.merged_into_id IS NULL AND l.archived_at IS NULL').merge(scopeFilter(user, 'lead', 'l'));
    const tz = user.timezone;
    const now = q.as_of ? new Date(q.as_of) : new Date();
    const today = localDate(now, tz);
    const todayRange = dateRangeUtc(today, today, tz);
    switch (q.view) {
      case 'my_active':
        w.add('l.owner_id = ? AND l.lifecycle_status = ANY(?::text[])', user.id, ACTIVE_STATUSES);
        break;
      case 'new_today':
        w.add('l.created_at >= ? AND l.created_at < ?', todayRange.start, todayRange.end);
        break;
      case 'unassigned':
        w.add('l.owner_id IS NULL AND l.lifecycle_status = ANY(?::text[])', ACTIVE_STATUSES);
        break;
      case 'due_today':
        w.add('l.next_action_at >= ? AND l.next_action_at < ? AND l.lifecycle_status = ANY(?::text[])', todayRange.start, todayRange.end, ACTIVE_STATUSES);
        break;
      case 'overdue':
        w.add('l.next_action_at < ? AND l.lifecycle_status = ANY(?::text[])', now, ACTIVE_STATUSES);
        break;
      case 'missing_next_action':
        w.add(`l.next_action_at IS NULL AND (l.next_action_exception IS NULL OR l.next_action_exception = '') AND l.lifecycle_status = ANY(?::text[])`, ACTIVE_STATUSES);
        break;
      case 'nurture':
        w.add(`l.lifecycle_status = 'nurture'`);
        break;
      case 'disqualified':
        w.add(`l.lifecycle_status = 'disqualified'`);
        break;
      case 'active':
        w.add('l.lifecycle_status = ANY(?::text[])', ACTIVE_STATUSES);
        break;
      case 'possible_duplicates':
        w.add('l.possible_duplicate_of IS NOT NULL AND l.duplicate_reviewed_at IS NULL');
        break;
      case 'all_team':
      default:
        break;
    }
    if (q.status) w.add('l.lifecycle_status = ANY(?::text[])', String(q.status).split(','));
    if (q.active === '1' || q.active === true) w.add('l.lifecycle_status = ANY(?::text[])', ACTIVE_STATUSES);
    if (q.owner_id === 'none') w.add('l.owner_id IS NULL');
    else if (q.owner_id === 'me') w.add('l.owner_id = ?', user.id);
    else w.addIf(q.owner_id, 'l.owner_id = ?', q.owner_id);
    w.addIf(q.assigned === '1', 'l.owner_id IS NOT NULL');
    if (q.team_id) w.add('l.owner_id IN (SELECT user_id FROM team_memberships WHERE team_id = ? AND ended_at IS NULL)', q.team_id);
    w.addIf(q.source_id, 'l.source_id = ANY(?::uuid[])', String(q.source_id ?? '').split(','));
    w.addIf(q.campaign_id, 'l.campaign_id = ?', q.campaign_id);
    w.addIf(q.campaign_source, 'l.campaign_source = ?', q.campaign_source);
    w.addIf(q.pipeline_stage, 'l.pipeline_stage = ANY(?::text[])', String(q.pipeline_stage ?? '').split(','));
    w.addIf(q.interested === '1', 'l.interested_at IS NOT NULL');
    w.addIf(q.proposal_sent === '1', 'l.proposal_sent_at IS NOT NULL');
    w.addIf(q.payment_status, 'l.payment_status = ?', q.payment_status);
    // Next actions are open tasks on the lead, or on its deal once converted.
    const openAction = `SELECT 1 FROM tasks t WHERE t.status = 'open' AND ((t.reference_type = 'lead' AND t.reference_id = l.id) OR (t.reference_type = 'deal' AND t.reference_id = l.converted_deal_id))`;
    const actionOwner = q.action_owner_id === 'me' ? user.id : q.action_owner_id;
    const dueDays = q.due_within_days !== undefined && q.due_within_days !== '' ? Number(q.due_within_days) : null;
    if (actionOwner || dueDays !== null) {
      const until = dueDays !== null ? dateRangeUtc(today, localDate(new Date(now.getTime() + dueDays * 86400000), tz), tz).end : null;
      w.add(
        `l.pipeline_stage = ANY(?::text[]) AND l.lifecycle_status <> 'disqualified' AND EXISTS (${openAction}${actionOwner ? ' AND t.owner_id = ?' : ''}${until ? ' AND t.due_at < ?' : ''})`,
        OPEN_PIPELINE_STAGES,
        ...(actionOwner ? [actionOwner] : []),
        ...(until ? [until] : []),
      );
    }
    w.addIf(q.service_id, '(l.service_category_id = ? OR l.secondary_service_id = ?)', q.service_id, q.service_id);
    w.addIf(q.priority, 'l.priority = ANY(?::text[])', String(q.priority ?? '').split(','));
    w.addIf(q.region, 'l.region ILIKE ?', `%${q.region}%`);
    w.addIf(q.consent, 'l.consent_status = ?', q.consent);
    w.addIf(q.rating_min, 'l.rating >= ?', Number(q.rating_min));
    w.addIf(q.tag_id, 'EXISTS (SELECT 1 FROM lead_tags lt WHERE lt.lead_id = l.id AND lt.tag_id = ?)', q.tag_id);
    w.addIf(q.organization_id, 'l.organization_id = ?', q.organization_id);
    w.addIf(q.legacy_status, 'l.legacy_status = ?', q.legacy_status);
    if (q.created_from || q.created_to) {
      const r = dateRangeUtc(q.created_from, q.created_to, tz);
      w.addIf(r.start, 'l.created_at >= ?', r.start);
      w.addIf(r.end, 'l.created_at < ?', r.end);
    }
    if (q.handled_from || q.handled_to) {
      // Leads handled: at least one qualifying human sales activity in range (edits/imports excluded)
      const r = dateRangeUtc(q.handled_from, q.handled_to, tz);
      w.add(
        `EXISTS (SELECT 1 FROM activities a WHERE a.reference_type = 'lead' AND a.reference_id = l.id AND a.is_sales_activity
            AND a.occurred_at >= COALESCE(?::timestamptz, '-infinity') AND a.occurred_at < COALESCE(?::timestamptz, 'infinity'))`,
        r.start,
        r.end,
      );
    }
    if (q.responded === '1') w.add('l.first_response_at IS NOT NULL');
    if (q.responded === '0') w.add('l.first_response_at IS NULL');
    if (q.sla_breached === '1') w.add('l.first_response_at IS NULL AND l.sla_due_at < ?', now);
    if (q.q) {
      const s = `%${String(q.q).trim()}%`;
      const digits = String(q.q).replace(/\D/g, '');
      w.add(
        `l.full_name ILIKE ? OR l.email ILIKE ? OR l.company_name ILIKE ?${digits.length >= 4 ? ' OR l.phone_normalized LIKE ?' : ''}`,
        s,
        s,
        s,
        ...(digits.length >= 4 ? [`%${digits}%`] : []),
      );
    }
    return w;
  }

  private static SORTS: Record<string, string> = {
    created: 'l.created_at',
    name: 'l.full_name',
    company: 'l.company_name',
    status: 'l.lifecycle_status',
    owner: 'owner_name',
    last_activity: 'l.last_activity_at',
    next_action: 'na.due_at',
    action_owner: 'na.owner_name',
    priority: `array_position(ARRAY['urgent','high','medium','low'], l.priority)`,
  };

  async list(user: AuthUser, q: any, page: number, pageSize: number) {
    const w = this.filter(user, q);
    const sortKey = LeadsService.SORTS[String(q.sort ?? 'created').replace(/^-/, '')] ?? 'l.created_at';
    const dir = String(q.sort ?? '-created').startsWith('-') || !q.sort ? 'DESC' : 'ASC';
    // When filtering by action owner, show that person's action rather than the earliest one overall.
    const actionOwner = q.action_owner_id === 'me' ? user.id : q.action_owner_id;
    const items = await this.db.query(
      `SELECT l.*, u.full_name AS owner_name, s.name AS source_name, sc.name AS service_name, c.name AS campaign_name,
         EXTRACT(EPOCH FROM (now() - l.created_at))::int / 86400 AS age_days,
         na.subject AS action_step, na.due_at AS action_due_at, na.owner_name AS action_owner_name,
         (l.lifecycle_status = ANY(?::text[]) AND l.next_action_at IS NULL AND COALESCE(l.next_action_exception, '') = '') AS missing_next_action,
         (l.lifecycle_status = ANY(?::text[]) AND l.next_action_at < now()) AS next_action_overdue,
         COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color)) FROM lead_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.lead_id = l.id), '[]') AS tags
       FROM leads l
       LEFT JOIN users u ON u.id = l.owner_id
       LEFT JOIN lead_sources s ON s.id = l.source_id
       LEFT JOIN service_categories sc ON sc.id = l.service_category_id
       LEFT JOIN campaigns c ON c.id = l.campaign_id
       LEFT JOIN LATERAL (SELECT t.subject, t.due_at, tu.full_name AS owner_name FROM tasks t LEFT JOIN users tu ON tu.id = t.owner_id
          WHERE t.status = 'open' AND ((t.reference_type = 'lead' AND t.reference_id = l.id) OR (t.reference_type = 'deal' AND t.reference_id = l.converted_deal_id))
          ${actionOwner ? 'AND t.owner_id = ?' : ''}
          ORDER BY t.due_at ASC NULLS LAST, t.created_at LIMIT 1) na ON TRUE
       WHERE ${w.sql}
       ORDER BY ${sortKey} ${dir} NULLS LAST, l.id LIMIT ? OFFSET ?`,
      [ACTIVE_STATUSES, ACTIVE_STATUSES, ...(actionOwner ? [actionOwner] : []), ...w.params, pageSize, (page - 1) * pageSize],
    );
    const total = await this.count(user, q);
    const fin = can(user, P.DEAL_FINANCIALS);
    return { items: fin ? items : items.map((l: any) => ({ ...l, quoted_value: null, closed_value: null, payment_link: null })), page, page_size: pageSize, total };
  }

  async count(user: AuthUser, q: any): Promise<number> {
    const w = this.filter(user, q);
    return (await this.db.one<any>(`SELECT count(*)::int AS c FROM leads l WHERE ${w.sql}`, w.params)).c;
  }

  async get(user: AuthUser, id: string) {
    requirePerm(user, P.LEAD_READ);
    const lead = await loadScoped<any>(this.db, user, 'lead', id);
    const [owner, source, service, campaign, tags, deals, assignments, contact, org, merges, shares] = await Promise.all([
      lead.owner_id ? this.db.one('SELECT id, full_name, email FROM users WHERE id = ?', [lead.owner_id]) : null,
      lead.source_id ? this.db.one('SELECT id, name, slug FROM lead_sources WHERE id = ?', [lead.source_id]) : null,
      lead.service_category_id ? this.db.one('SELECT id, name, qualification_schema FROM service_categories WHERE id = ?', [lead.service_category_id]) : null,
      lead.campaign_id ? this.db.one('SELECT id, name FROM campaigns WHERE id = ?', [lead.campaign_id]) : null,
      this.db.query('SELECT t.* FROM lead_tags lt JOIN tags t ON t.id = lt.tag_id WHERE lt.lead_id = ?', [id]),
      this.db.query(
        `SELECT d.id, d.title, d.outcome, d.amount, d.currency, ds.name AS stage_name FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id WHERE d.lead_id = ? ORDER BY d.created_at`,
        [id],
      ),
      this.db.query(
        `SELECT h.*, pu.full_name AS previous_owner_name, nu.full_name AS new_owner_name, au.full_name AS assigned_by_name
           FROM lead_assignment_history h LEFT JOIN users pu ON pu.id = h.previous_owner_id LEFT JOIN users nu ON nu.id = h.new_owner_id
           LEFT JOIN users au ON au.id = h.assigned_by WHERE h.lead_id = ? ORDER BY h.assigned_at DESC`,
        [id],
      ),
      lead.contact_id ? this.db.one('SELECT * FROM contacts WHERE id = ?', [lead.contact_id]) : null,
      lead.organization_id ? this.db.one('SELECT * FROM organizations WHERE id = ?', [lead.organization_id]) : null,
      this.db.query('SELECT merged_id, merged_at FROM lead_merges WHERE survivor_id = ?', [id]),
      this.db.query('SELECT rs.user_id, u.full_name FROM record_shares rs JOIN users u ON u.id = rs.user_id WHERE rs.entity_type = ? AND rs.entity_id = ?', ['lead', id]),
    ]);
    const revenueRefs = lead.organization_id
      ? await this.db.query('SELECT id, doc_type, external_system, external_record_id, amount, currency, verification_status FROM external_revenue_references WHERE organization_id = ?', [lead.organization_id])
      : [];
    const openActions = await this.db.query(
      `SELECT t.id, t.subject, t.due_at, t.owner_id, u.full_name AS owner_name FROM tasks t LEFT JOIN users u ON u.id = t.owner_id
        WHERE t.status = 'open' AND ((t.reference_type = 'lead' AND t.reference_id = ?) OR (t.reference_type = 'deal' AND t.reference_id = ?))
        ORDER BY t.due_at ASC NULLS LAST, t.created_at`,
      [id, lead.converted_deal_id],
    );
    return {
      ...lead,
      ...(can(user, P.DEAL_FINANCIALS) ? {} : { quoted_value: null, closed_value: null, payment_link: null }),
      open_actions: openActions,
      owner,
      source,
      service,
      campaign,
      tags,
      deals: can(user, P.DEAL_FINANCIALS) ? deals : deals.map((d: any) => ({ ...d, amount: null })),
      assignment_history: assignments,
      contact,
      organization: org,
      merged_leads: merges,
      shared_with: shares,
      external_revenue_references: can(user, P.REVENUE_READ) ? revenueRefs : [],
      qualification_complete: await this.qualificationComplete(lead),
      missing_qualification_fields: await this.missingQualification(lead),
      allowed_transitions: this.allowedTransitions(user, lead.lifecycle_status),
    };
  }

  allowedTransitions(user: AuthUser, from: string) {
    const t = TRANSITIONS[from] ?? [];
    if (from === 'disqualified' && !can(user, P.LEAD_REOPEN)) return [];
    return t;
  }

  async missingQualification(lead: any): Promise<string[]> {
    const required: string[] = await this.settings.get('qualification_required_fields');
    return required.filter((f) => {
      const v = f.startsWith('qualification.') ? lead.qualification?.[f.split('.')[1]] : lead[f];
      return v === null || v === undefined || String(v).trim() === '';
    });
  }

  async qualificationComplete(lead: any) {
    return (await this.missingQualification(lead)).length === 0;
  }

  // ================================================================ duplicates
  /** Likely duplicates by normalised email, phone and organisation. Never auto-merges. */
  async findDuplicates(user: AuthUser | null, input: { email?: string | null; phone?: string | null; company_name?: string | null; full_name?: string | null }, excludeId?: string) {
    const email = normalizeEmail(input.email);
    const phone = normalizePhone(input.phone);
    const org = normalizeOrg(input.company_name);
    if (!email && !phone && !org) return [];
    const conds: string[] = [];
    const params: any[] = [];
    if (email) conds.push('l.email_normalized = ?') && params.push(email);
    if (phone) conds.push('l.phone_normalized = ?') && params.push(phone);
    if (org && input.full_name) conds.push('(l.company_normalized = ? AND lower(l.full_name) = lower(?))') && params.push(org, input.full_name);
    const leads = await this.db.query<any>(
      `SELECT l.id, l.full_name, l.email, l.phone_raw, l.company_name, l.lifecycle_status, l.owner_id, l.created_at, u.full_name AS owner_name,
              l.email_normalized, l.phone_normalized, l.company_normalized
         FROM leads l LEFT JOIN users u ON u.id = l.owner_id
        WHERE l.merged_into_id IS NULL AND l.archived_at IS NULL AND (${conds.join(' OR ')}) ${excludeId ? 'AND l.id <> ?' : ''}
        ORDER BY l.created_at DESC LIMIT 20`,
      excludeId ? [...params, excludeId] : params,
    );
    const contactConds: string[] = [];
    const cparams: any[] = [];
    if (email) contactConds.push('c.email_normalized = ?') && cparams.push(email);
    if (phone) contactConds.push('c.phone_normalized = ?') && cparams.push(phone);
    const contacts = contactConds.length
      ? await this.db.query<any>(
          `SELECT c.id, c.full_name, c.email, c.phone_raw, o.company_name, c.email_normalized, c.phone_normalized
             FROM contacts c LEFT JOIN organizations o ON o.id = c.organization_id
            WHERE c.archived_at IS NULL AND (${contactConds.join(' OR ')}) LIMIT 10`,
          cparams,
        )
      : [];
    const reasons = (r: any) => [
      ...(email && r.email_normalized === email ? ['email'] : []),
      ...(phone && r.phone_normalized === phone ? ['phone'] : []),
      ...(org && r.company_normalized === org ? ['organisation + name'] : []),
    ];
    // Users only see details of records within their scope; others are reported as restricted.
    const visible = new Set<string>();
    if (user && leads.length) {
      const s = scopeFilter(user, 'lead', 'l');
      const rows = await this.db.query<any>(`SELECT l.id FROM leads l WHERE l.id = ANY(?::uuid[]) AND (${s.sql})`, [leads.map((l) => l.id), ...s.params]);
      rows.forEach((r) => visible.add(r.id));
    }
    return [
      ...leads.map((l) =>
        !user || visible.has(l.id)
          ? { type: 'lead', id: l.id, full_name: l.full_name, email: l.email, phone: l.phone_raw, company_name: l.company_name, status: l.lifecycle_status, owner_name: l.owner_name, created_at: l.created_at, match: reasons(l) }
          : { type: 'lead', id: null, restricted: true, owner_name: l.owner_name, status: l.lifecycle_status, match: reasons(l) },
      ),
      ...contacts.map((c) => ({ type: 'contact', id: c.id, full_name: c.full_name, email: c.email, phone: c.phone_raw, company_name: c.company_name, match: reasons(c) })),
    ];
  }

  // ================================================================ create / update
  async create(user: AuthUser, body: any, opts: { via?: 'ui' | 'intake' | 'import' | 'webhook' | 'migration'; suppressAutomation?: boolean; skipDuplicateCheck?: boolean; contactOptional?: boolean } = {}) {
    if (user.via !== 'system') {
      if (opts.via === 'intake') requirePerm(user, P.LEAD_INTAKE);
      else requirePerm(user, P.LEAD_CREATE);
    }
    const b = parse(leadInput, body);
    const emailNorm = b.email ? normalizeEmail(b.email) : null;
    if (b.email && !emailNorm) throw unprocessable('Validation failed', [{ field: 'email', message: 'Invalid email address' }]);
    const phoneNorm = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phoneNorm) throw unprocessable('Validation failed', [{ field: 'phone', message: 'Invalid phone number' }]);
    // A LinkedIn lead may arrive with only a profile link; the connector that imports it says so.
    if (!b.email && !b.phone && !opts.contactOptional) throw unprocessable('Validation failed', [{ field: 'email', message: 'Provide at least an email or a phone number' }]);
    if ((opts.via === 'ui' || opts.via === 'import') && !b.campaign_source) {
      throw unprocessable('Validation failed', [{ field: 'campaign_source', message: 'Select the campaign channel' }]);
    }
    if (b.owner_id) {
      if (user.via !== 'system' && b.owner_id !== user.id) requirePerm(user, P.LEAD_ASSIGN);
      if (user.via !== 'system') assertCanSeeOwner(user, b.owner_id);
      await this.assertAssignableOwner(b.owner_id);
    }
    // Interactive creation: block and show matches. Automated intake (web/API/webhook/import): create but flag for
    // review in the duplicate queue. Either way no silent duplicate and never an automatic merge.
    let possibleDuplicateOf: string | null = null;
    const automated = ['intake', 'webhook', 'import'].includes(opts.via ?? 'ui');
    if (!opts.skipDuplicateCheck && !b.confirm_not_duplicate) {
      const dups = await this.findDuplicates(user.via === 'system' || automated ? null : user, { ...b });
      if (dups.length && !automated) {
        throw conflict('Possible duplicate found. Review the matches or confirm this is a new lead.', dups.map((d) => ({ ...d, field: 'duplicate' })));
      }
      possibleDuplicateOf = dups.find((d) => d.type === 'lead' && d.id)?.id ?? null;
    }
    // Sales Executives creating a lead own it by default (unless assigned by a manager/ops).
    const ownerId = b.owner_id ?? (user.via === 'jwt' && user.role === 'sales_exec' ? user.id : null);
    const id = uuid();
    return this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO leads (id, full_name, email, email_normalized, phone_raw, phone_normalized, company_name, company_normalized, designation,
           organization_id, source_id, campaign_id, campaign_source, source_detail, channel, service_category_id, secondary_service_id, owner_id, priority, rating,
           region, consent_status, message, qualification, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, b.full_name, b.email ?? null, emailNorm, b.phone ?? null, phoneNorm, b.company_name ?? null, normalizeOrg(b.company_name), b.designation ?? null,
          b.organization_id ?? null, b.source_id ?? null, b.campaign_id ?? null, b.campaign_source ?? null, b.source_detail ?? null, b.channel ?? null,
          b.service_category_id ?? null, b.secondary_service_id ?? null, ownerId, b.priority ?? 'medium', b.rating ?? null,
          b.region ?? null, b.consent_status ?? 'unknown', b.message ?? null, b.qualification ?? {},
          user.via === 'system' ? null : user.id, user.via === 'system' ? null : user.id,
        ],
      );
      for (const t of b.tag_ids ?? []) await this.db.query('INSERT INTO lead_tags (lead_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [id, t]);
      if (possibleDuplicateOf) await this.db.query('UPDATE leads SET possible_duplicate_of = ? WHERE id = ?', [possibleDuplicateOf, id]);
      // First-response SLA clock (business hours aware).
      const sla = await this.settings.get('sla');
      const wh = await this.settings.workingHours();
      await this.db.query('UPDATE leads SET sla_due_at = ? WHERE id = ?', [addBusinessMinutes(new Date(), sla.first_response_minutes, wh), id]);
      if (ownerId) {
        await this.db.query('INSERT INTO lead_assignment_history (id, lead_id, new_owner_id, assigned_by, reason) VALUES (?, ?, ?, ?, ?)', [
          uuid(), id, ownerId, user.via === 'system' ? null : user.id, 'Set at creation',
        ]);
      }
      if (b.consent_status && b.consent_status !== 'unknown') {
        await this.db.query(`INSERT INTO consent_events (id, reference_type, reference_id, channel, status, source, actor_id) VALUES (?, 'lead', ?, 'all', ?, ?, ?)`, [
          uuid(), id, b.consent_status, opts.via ?? 'ui', user.via === 'jwt' ? user.id : null,
        ]);
      }
      // The enquiry itself is part of the timeline (not counted as a human sales activity).
      await this.activities.insertActivity(user.via === 'system' ? null : user, {
        activity_type: 'enquiry',
        direction: 'inbound',
        subject: `Enquiry received via ${opts.via ?? 'ui'}`,
        body: b.message ?? null,
        reference_type: 'lead',
        reference_id: id,
      });
      const lead = await this.db.one<any>(`SELECT l.*, s.slug AS source_slug FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id WHERE l.id = ?`, [id]);
      await this.events.audit(user, 'lead', id, 'created', null, { ...b, via: opts.via ?? 'ui' });
      await this.events.emit(
        EVENTS.LEAD_CREATED,
        'lead',
        id,
        { lead_id: id, owner_id: ownerId, source_slug: lead.source_slug, via: opts.via ?? 'ui', suppress_automation: !!opts.suppressAutomation },
        user,
      );
      return lead;
    });
  }

  async update(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.LEAD_UPDATE);
    const b = parse(leadInput.partial().extend({ version: z.number().int(), next_action_exception: z.string().max(500).nullable().optional() }), body);
    const before = await loadScoped<any>(this.db, user, 'lead', id);
    if (before.merged_into_id) throw badRequest('This lead was merged into another lead');
    if ('owner_id' in body || 'lifecycle_status' in body) throw badRequest('Use the assign and status endpoints to change owner or status');
    const patch: any = {};
    for (const k of UPDATABLE) if (k in b) patch[k] = (b as any)[k];
    if ('email' in patch) {
      patch.email_normalized = patch.email ? normalizeEmail(patch.email) : null;
      if (patch.email && !patch.email_normalized) throw unprocessable('Validation failed', [{ field: 'email', message: 'Invalid email address' }]);
    }
    if ('phone' in patch) {
      patch.phone_raw = patch.phone;
      patch.phone_normalized = patch.phone ? normalizePhone(patch.phone) : null;
      if (patch.phone && !patch.phone_normalized) throw unprocessable('Validation failed', [{ field: 'phone', message: 'Invalid phone number' }]);
      delete patch.phone;
    }
    if ('company_name' in patch) patch.company_normalized = normalizeOrg(patch.company_name);
    if ('qualification' in patch) patch.qualification = { ...(before.qualification ?? {}), ...(patch.qualification ?? {}) };
    const d = diff(before, patch);
    return this.db.tx(async () => {
      if (d.changed.length) {
        const sets = d.changed.map((k) => `${k} = ?`).join(', ');
        const res = await this.db.query(
          `UPDATE leads SET ${sets}, version = version + 1, updated_by = ?, updated_at = now() WHERE id = ? AND version = ? RETURNING id`,
          [...d.changed.map((k) => patch[k]), user.id, id, b.version],
        );
        if (!res.length) throw conflict('This lead was changed by someone else. Reload and try again.', [{ field: 'version', message: 'stale version' }]);
        if ('consent_status' in d.after) {
          await this.db.query(`INSERT INTO consent_events (id, reference_type, reference_id, channel, status, source, actor_id) VALUES (?, 'lead', ?, 'all', ?, 'ui', ?)`, [
            uuid(), id, patch.consent_status === 'unknown' ? 'opt_out' : patch.consent_status, user.id,
          ]);
        }
        await this.events.audit(user, 'lead', id, 'updated', d.before, d.after);
        await this.events.emit(EVENTS.LEAD_UPDATED, 'lead', id, { lead_id: id, changed: d.changed }, user);
      } else if (before.version !== b.version) {
        throw conflict('This lead was changed by someone else. Reload and try again.');
      }
      if (b.tag_ids) {
        await this.db.query('DELETE FROM lead_tags WHERE lead_id = ?', [id]);
        for (const t of b.tag_ids) await this.db.query('INSERT INTO lead_tags (lead_id, tag_id) VALUES (?, ?)', [id, t]);
      }
      return this.db.one('SELECT * FROM leads WHERE id = ?', [id]);
    });
  }

  // ================================================================ assignment
  private async assertAssignableOwner(ownerId: string) {
    const o = await this.db.one<any>('SELECT id, active, is_service FROM users WHERE id = ?', [ownerId]);
    if (!o || !o.active || o.is_service) throw badRequest('Owner must be an active user');
  }

  async assign(user: AuthUser, id: string, ownerId: string | null, reason: string | null, ruleId: string | null = null, opts: { skipPerm?: boolean } = {}) {
    if (user.via !== 'system' && !opts.skipPerm) requirePerm(user, P.LEAD_ASSIGN);
    const before = user.via === 'system' ? await this.db.one<any>('SELECT * FROM leads WHERE id = ?', [id]) : await loadScoped<any>(this.db, user, 'lead', id);
    if (!before) throw notFound('Lead');
    if (ownerId) {
      await this.assertAssignableOwner(ownerId);
      if (user.via !== 'system') assertCanSeeOwner(user, ownerId);
    }
    if (before.owner_id === ownerId) return before;
    return this.db.tx(async () => {
      const historyId = uuid();
      await this.db.query('UPDATE leads SET owner_id = ?, version = version + 1, updated_at = now() WHERE id = ?', [ownerId, id]);
      await this.db.query(
        'INSERT INTO lead_assignment_history (id, lead_id, previous_owner_id, new_owner_id, assigned_by, reason, rule_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [historyId, id, before.owner_id, ownerId, user.via === 'system' ? null : user.id, reason, ruleId],
      );
      // Re-point open tasks owned by the previous owner so follow-ups move with the lead.
      if (ownerId) {
        await this.db.query(`UPDATE tasks SET owner_id = ? WHERE reference_type = 'lead' AND reference_id = ? AND status = 'open' AND (owner_id IS NULL OR owner_id = ?)`, [
          ownerId, id, before.owner_id,
        ]);
      }
      const names = await this.db.query<any>('SELECT id, full_name FROM users WHERE id = ANY(?::uuid[])', [[before.owner_id, ownerId].filter(Boolean)]);
      const nm = (x: string | null) => names.find((n) => n.id === x)?.full_name ?? 'Unassigned';
      await this.activities.insertActivity(user.via === 'system' ? null : user, {
        activity_type: 'assignment',
        direction: 'internal',
        subject: `Owner changed: ${nm(before.owner_id)} -> ${nm(ownerId)}`,
        body: reason,
        reference_type: 'lead',
        reference_id: id,
      });
      await this.events.audit(user, 'lead', id, 'assigned', { owner_id: before.owner_id }, { owner_id: ownerId }, reason);
      await this.events.emit(EVENTS.LEAD_ASSIGNED, 'lead', id, { lead_id: id, previous_owner_id: before.owner_id, new_owner_id: ownerId, rule_id: ruleId }, user);
      if (ownerId && ownerId !== (user.via === 'system' ? null : user.id) && user.via !== 'system') {
        await this.notifications.notify({
          recipient_id: ownerId,
          type: 'lead_assigned',
          title: `Lead assigned to you: ${before.full_name}`,
          body: reason ?? null,
          link: `/leads/${id}`,
          entity_type: 'lead',
          entity_id: id,
          idempotency_key: `assign:${historyId}`,
        });
      }
      return this.db.one('SELECT * FROM leads WHERE id = ?', [id]);
    });
  }

  /** Round-robin or workload-based owner selection among eligible active sales users. */
  async pickOwner(): Promise<string | null> {
    const cfg = await this.settings.get('assignment');
    if (cfg.mode === 'manual') return null;
    const eligible = await this.db.query<any>(
      `SELECT id FROM users WHERE active AND NOT is_service AND id = ANY(?::uuid[]) ORDER BY full_name, id`,
      [cfg.eligible_user_ids ?? []],
    );
    if (!eligible.length) return null;
    if (cfg.mode === 'workload') {
      const r = await this.db.one<any>(
        `SELECT u.id FROM users u LEFT JOIN leads l ON l.owner_id = u.id AND l.lifecycle_status = ANY(?::text[]) AND l.merged_into_id IS NULL
          WHERE u.id = ANY(?::uuid[]) GROUP BY u.id ORDER BY count(l.id) ASC, u.id LIMIT 1`,
        [ACTIVE_STATUSES, eligible.map((e) => e.id)],
      );
      return r?.id ?? null;
    }
    const ids = eligible.map((e) => e.id);
    const lastIdx = ids.indexOf(cfg.last_assigned_user_id);
    const next = ids[(lastIdx + 1) % ids.length];
    await this.settings.set('assignment', { ...cfg, last_assigned_user_id: next });
    return next;
  }

  // ================================================================ lifecycle
  async changeStatus(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.LEAD_UPDATE);
    const b = parse(
      z.object({
        status: z.enum(LIFECYCLE),
        reason: z.string().max(200).nullable().optional(),
        notes: z.string().max(5000).nullable().optional(),
        nurture_review_at: z.coerce.date().nullable().optional(),
        version: z.number().int().optional(),
      }),
      body,
    );
    const lead = await loadScoped<any>(this.db, user, 'lead', id);
    const from = lead.lifecycle_status;
    if (from === b.status) return lead;
    if (b.status === 'converted') throw badRequest('Use the convert operation to convert a lead to a deal');
    if (!(TRANSITIONS[from] ?? []).includes(b.status)) throw unprocessable(`Cannot move a lead from ${from} to ${b.status}`);
    if (from === 'disqualified') requirePerm(user, P.LEAD_REOPEN);
    const errors: any[] = [];
    if (b.status === 'disqualified') {
      if (!b.reason) errors.push({ field: 'reason', message: 'Disqualification reason is required' });
      else if (!(await this.db.one(`SELECT id FROM lookup_values WHERE kind = 'disqualification_reason' AND name = ? AND active`, [b.reason]))) {
        errors.push({ field: 'reason', message: 'Select a configured disqualification reason' });
      }
    }
    if (b.status === 'nurture') {
      if (!b.reason) errors.push({ field: 'reason', message: 'Nurture reason is required' });
      if (!b.nurture_review_at) errors.push({ field: 'nurture_review_at', message: 'Next review date is required' });
    }
    if (b.status === 'qualified') {
      const missing = await this.missingQualification(lead);
      for (const m of missing) errors.push({ field: m, message: 'Required before marking the lead Qualified' });
    }
    if (errors.length) throw unprocessable('Status change requirements not met', errors);
    return this.db.tx(async () => {
      const res = await this.db.query(
        `UPDATE leads SET lifecycle_status = ?, disqualification_reason = ?, disqualification_notes = ?, nurture_reason = ?, nurture_review_at = ?,
           version = version + 1, updated_by = ?, updated_at = now()
         WHERE id = ? AND lifecycle_status = ? ${b.version !== undefined ? 'AND version = ?' : ''} RETURNING id`,
        [
          b.status, b.status === 'disqualified' ? b.reason : null, b.status === 'disqualified' ? b.notes ?? null : null,
          b.status === 'nurture' ? b.reason : null, b.status === 'nurture' ? b.nurture_review_at : null, user.id, id, from,
          ...(b.version !== undefined ? [b.version] : []),
        ],
      );
      if (!res.length) throw conflict('This lead was changed by someone else. Reload and try again.');
      if (b.status === 'disqualified') {
        // Closed from active queue: cancel open follow-ups.
        await this.db.query(`UPDATE tasks SET status = 'cancelled', updated_at = now() WHERE reference_type = 'lead' AND reference_id = ? AND status = 'open'`, [id]);
        await this.activities.refreshNextAction('lead', id);
      }
      if (b.status === 'qualified') await advanceLeadStage(this.db, id, 'interested');
      if (b.status === 'disqualified') await setLeadStage(this.db, id, 'closed_lost');
      else if (from === 'disqualified') await setLeadStage(this.db, id, await reopenedStage(this.db, id));
      await this.activities.insertActivity(user, {
        activity_type: 'status_change',
        direction: 'internal',
        subject: `Status: ${from} -> ${b.status}`,
        body: [b.reason, b.notes].filter(Boolean).join(' - ') || null,
        reference_type: 'lead',
        reference_id: id,
      });
      await this.events.audit(user, 'lead', id, 'status_changed', { lifecycle_status: from }, { lifecycle_status: b.status }, b.reason ?? null);
      await this.events.emit(EVENTS.LEAD_STATUS_CHANGED, 'lead', id, { lead_id: id, from, to: b.status, reason: b.reason ?? null }, user);
      return this.db.one('SELECT * FROM leads WHERE id = ?', [id]);
    });
  }

  // ================================================================ conversion
  /**
   * Convert a qualified lead into native Organization, Contact and Deal records in one transaction.
   * Idempotent: retrying returns the same records and never creates duplicates.
   */
  async convert(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.LEAD_CONVERT, P.DEAL_CREATE);
    const b = parse(
      z.object({
        deal_title: z.string().min(2).max(200).optional(),
        amount: z.number().min(0).nullable().optional(),
        currency: z.string().length(3).optional(),
        expected_close_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        organization_id: z.string().uuid().nullable().optional(),
        contact_id: z.string().uuid().nullable().optional(),
        create_organization: z.boolean().default(true),
        stage_id: z.string().uuid().optional(),
        allow_unqualified: z.boolean().optional(),
      }),
      body,
    );
    await loadScoped(this.db, user, 'lead', id);
    return this.db.tx(async () => {
      const lead = await this.db.one<any>('SELECT * FROM leads WHERE id = ? FOR UPDATE', [id]);
      if (!lead) throw notFound('Lead');
      if (lead.lifecycle_status === 'converted' && lead.converted_deal_id) {
        return { idempotent_replay: true, ...(await this.conversionResult(lead.converted_deal_id)) };
      }
      if (lead.lifecycle_status !== 'qualified') {
        if (!(b.allow_unqualified && can(user, P.LEAD_ASSIGN))) throw unprocessable('Only Qualified leads can be converted', [{ field: 'lifecycle_status', message: `Lead is ${lead.lifecycle_status}` }]);
      }
      const company = await this.settings.get('company');
      // Organization: explicit -> already linked -> same normalised name -> create
      let orgId: string | null = b.organization_id ?? lead.organization_id ?? null;
      if (!orgId && lead.company_name) {
        const existing = await this.db.one<any>('SELECT id FROM organizations WHERE name_normalized = ? AND archived_at IS NULL ORDER BY created_at LIMIT 1', [normalizeOrg(lead.company_name)]);
        orgId = existing?.id ?? null;
        if (!orgId && b.create_organization) {
          orgId = uuid();
          await this.db.query('INSERT INTO organizations (id, company_name, name_normalized, region, account_owner_id, created_by) VALUES (?, ?, ?, ?, ?, ?)', [
            orgId, lead.company_name, normalizeOrg(lead.company_name), lead.region, lead.owner_id, user.id,
          ]);
          await this.events.audit(user, 'organization', orgId, 'created', null, { company_name: lead.company_name, from_lead: id });
        }
      }
      // Contact: explicit -> linked -> matching email/phone -> create
      let contactId: string | null = b.contact_id ?? lead.contact_id ?? null;
      if (!contactId) {
        const match = await this.db.one<any>(
          `SELECT id FROM contacts WHERE archived_at IS NULL AND ((email_normalized IS NOT NULL AND email_normalized = ?) OR (phone_normalized IS NOT NULL AND phone_normalized = ?)) ORDER BY created_at LIMIT 1`,
          [lead.email_normalized, lead.phone_normalized],
        );
        contactId = match?.id ?? null;
        if (!contactId) {
          contactId = uuid();
          await this.db.query(
            `INSERT INTO contacts (id, full_name, email, email_normalized, phone_raw, phone_normalized, designation, organization_id, owner_id, consent_status, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [contactId, lead.full_name, lead.email, lead.email_normalized, lead.phone_raw, lead.phone_normalized, lead.designation, orgId, lead.owner_id, lead.consent_status, user.id],
          );
          await this.events.audit(user, 'contact', contactId, 'created', null, { full_name: lead.full_name, from_lead: id });
        } else if (orgId) {
          await this.db.query('UPDATE contacts SET organization_id = COALESCE(organization_id, ?) WHERE id = ?', [orgId, contactId]);
        }
      }
      const pipeline = lead.service_category_id
        ? await this.db.one<any>('SELECT COALESCE(sc.default_pipeline_id, (SELECT id FROM pipelines WHERE is_default LIMIT 1)) AS id FROM service_categories sc WHERE sc.id = ?', [lead.service_category_id])
        : await this.db.one<any>('SELECT id FROM pipelines WHERE is_default LIMIT 1');
      const stage = b.stage_id
        ? await this.db.one<any>('SELECT * FROM deal_stages WHERE id = ? AND pipeline_id = ? AND NOT is_won AND NOT is_lost AND active', [b.stage_id, pipeline.id])
        : await this.db.one<any>('SELECT * FROM deal_stages WHERE pipeline_id = ? AND NOT is_won AND NOT is_lost AND active ORDER BY sort LIMIT 1', [pipeline.id]);
      if (!stage) throw badRequest('Invalid initial stage');
      const service = lead.service_category_id ? await this.db.one<any>('SELECT name FROM service_categories WHERE id = ?', [lead.service_category_id]) : null;
      const dealId = uuid();
      await this.db.query(
        `INSERT INTO deals (id, title, lead_id, organization_id, primary_contact_id, service_category_id, pipeline_id, stage_id, owner_id, amount, currency,
           probability, expected_close_at, needs_summary, conversion_key, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          dealId, b.deal_title ?? `${lead.company_name ?? lead.full_name}${service ? ' - ' + service.name : ''}`, id, orgId, contactId,
          lead.service_category_id, pipeline.id, stage.id, lead.owner_id ?? user.id, b.amount ?? null, b.currency ?? company.base_currency,
          stage.probability, b.expected_close_at ?? null, lead.qualification?.problem ?? null, `lead:${id}`, user.id, user.id,
        ],
      );
      await this.db.query('INSERT INTO deal_stage_history (id, deal_id, from_stage_id, to_stage_id, changed_by, reason) VALUES (?, ?, NULL, ?, ?, ?)', [
        uuid(), dealId, stage.id, user.id, 'Created from lead conversion',
      ]);
      // Preserve the complete lead timeline on the deal without duplicating entries.
      await this.db.query(
        `INSERT INTO activity_links (activity_id, reference_type, reference_id)
           SELECT id, 'deal', ? FROM activities WHERE reference_type = 'lead' AND reference_id = ? ON CONFLICT DO NOTHING`,
        [dealId, id],
      );
      await this.db.query(`UPDATE tasks SET reference_type = 'deal', reference_id = ? WHERE reference_type = 'lead' AND reference_id = ? AND status = 'open'`, [dealId, id]);
      await this.db.query(
        `UPDATE leads SET lifecycle_status = 'converted', converted_at = now(), converted_deal_id = ?, contact_id = ?, organization_id = ?,
           next_action = NULL, next_action_at = NULL, version = version + 1, updated_by = ?, updated_at = now() WHERE id = ?`,
        [dealId, contactId, orgId, user.id, id],
      );
      await this.activities.refreshNextAction('deal', dealId);
      await syncLeadFromDeal(this.db, dealId);
      await this.activities.insertActivity(user, {
        activity_type: 'status_change',
        direction: 'internal',
        subject: `Converted to deal`,
        reference_type: 'lead',
        reference_id: id,
        meta: { deal_id: dealId },
      });
      await this.events.audit(user, 'lead', id, 'converted', { lifecycle_status: lead.lifecycle_status }, { lifecycle_status: 'converted', deal_id: dealId, contact_id: contactId, organization_id: orgId });
      await this.events.emit(EVENTS.LEAD_CONVERTED, 'lead', id, { lead_id: id, deal_id: dealId, contact_id: contactId, organization_id: orgId }, user);
      await this.events.emit(EVENTS.DEAL_CREATED, 'deal', dealId, { deal_id: dealId, lead_id: id, owner_id: lead.owner_id ?? user.id, stage_id: stage.id }, user);
      return { idempotent_replay: false, ...(await this.conversionResult(dealId)) };
    });
  }

  private async conversionResult(dealId: string) {
    const deal = await this.db.one<any>('SELECT * FROM deals WHERE id = ?', [dealId]);
    return {
      deal,
      contact: deal.primary_contact_id ? await this.db.one('SELECT * FROM contacts WHERE id = ?', [deal.primary_contact_id]) : null,
      organization: deal.organization_id ? await this.db.one('SELECT * FROM organizations WHERE id = ?', [deal.organization_id]) : null,
    };
  }

  // ================================================================ merge / share / bulk
  /** Explicit, audited merge of a duplicate into a survivor. History is preserved, never deleted. */
  async merge(user: AuthUser, survivorId: string, body: any) {
    requirePerm(user, P.LEAD_MERGE);
    const b = parse(z.object({ duplicate_id: z.string().uuid(), reason: z.string().max(300).optional() }), body);
    if (b.duplicate_id === survivorId) throw badRequest('Cannot merge a lead into itself');
    const survivor = await loadScoped<any>(this.db, user, 'lead', survivorId);
    const dup = await loadScoped<any>(this.db, user, 'lead', b.duplicate_id);
    if (dup.lifecycle_status === 'converted' && survivor.lifecycle_status === 'converted') throw badRequest('Both leads are converted; merge the deals/contacts instead');
    return this.db.tx(async () => {
      await this.db.query('INSERT INTO lead_merges (id, survivor_id, merged_id, merged_by, snapshot) VALUES (?, ?, ?, ?, ?)', [uuid(), survivorId, dup.id, user.id, dup]);
      const fill = ['email', 'email_normalized', 'phone_raw', 'phone_normalized', 'company_name', 'company_normalized', 'designation', 'organization_id', 'source_id', 'campaign_id', 'campaign_source', 'service_category_id', 'region', 'message', 'quoted_value', 'closed_value', 'payment_link', 'interested_at', 'proposal_sent_at'];
      const sets = fill.map((f) => `${f} = COALESCE(${f}, ?)`).join(', ');
      await this.db.query(`UPDATE leads SET ${sets}, qualification = ?::jsonb || qualification, version = version + 1, updated_at = now() WHERE id = ?`, [
        ...fill.map((f) => dup[f]),
        dup.qualification ?? {},
        survivorId,
      ]);
      await this.db.query(`UPDATE activities SET reference_id = ? WHERE reference_type = 'lead' AND reference_id = ?`, [survivorId, dup.id]);
      await this.db.query(`UPDATE tasks SET reference_id = ? WHERE reference_type = 'lead' AND reference_id = ?`, [survivorId, dup.id]);
      await this.db.query(`UPDATE deals SET lead_id = ? WHERE lead_id = ?`, [survivorId, dup.id]);
      await this.db.query(`UPDATE demo_meetings SET lead_id = ? WHERE lead_id = ?`, [survivorId, dup.id]);
      await this.db.query(`INSERT INTO lead_tags (lead_id, tag_id) SELECT ?, tag_id FROM lead_tags WHERE lead_id = ? ON CONFLICT DO NOTHING`, [survivorId, dup.id]);
      await this.db.query(`UPDATE leads SET merged_into_id = ?, archived_at = now(), updated_at = now() WHERE id = ?`, [survivorId, dup.id]);
      await this.db.query(`UPDATE leads SET duplicate_reviewed_at = now() WHERE id = ?`, [survivorId]);
      await this.activities.refreshNextAction('lead', survivorId);
      await this.activities.insertActivity(user, {
        activity_type: 'system',
        direction: 'internal',
        subject: `Merged duplicate lead ${dup.full_name}`,
        body: b.reason ?? null,
        reference_type: 'lead',
        reference_id: survivorId,
      });
      await this.events.audit(user, 'lead', survivorId, 'merged', { merged_id: dup.id }, { survivor_id: survivorId }, b.reason ?? null);
      await this.events.emit(EVENTS.LEAD_MERGED, 'lead', survivorId, { survivor_id: survivorId, merged_id: dup.id }, user);
      return this.db.one('SELECT * FROM leads WHERE id = ?', [survivorId]);
    });
  }

  async markNotDuplicate(user: AuthUser, id: string) {
    requirePerm(user, P.LEAD_MERGE);
    await loadScoped(this.db, user, 'lead', id);
    await this.db.tx(async () => {
      await this.db.query('UPDATE leads SET duplicate_reviewed_at = now() WHERE id = ?', [id]);
      await this.events.audit(user, 'lead', id, 'duplicate_reviewed', null, { decision: 'not_duplicate' });
    });
    return { ok: true };
  }

  async share(user: AuthUser, id: string, body: any) {
    requirePerm(user, P.RECORD_SHARE);
    const b = parse(z.object({ user_ids: z.array(z.string().uuid()), mode: z.enum(['add', 'remove']).default('add') }), body);
    const lead = await loadScoped<any>(this.db, user, 'lead', id);
    if (user.scope === 'own' && lead.owner_id !== user.id) throw forbidden('Only the owner can share this lead');
    await this.db.tx(async () => {
      for (const uid of b.user_ids) {
        if (b.mode === 'add') await this.db.query('INSERT INTO record_shares (entity_type, entity_id, user_id, granted_by) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', ['lead', id, uid, user.id]);
        else await this.db.query('DELETE FROM record_shares WHERE entity_type = ? AND entity_id = ? AND user_id = ?', ['lead', id, uid]);
      }
      await this.events.audit(user, 'lead', id, b.mode === 'add' ? 'shared' : 'unshared', null, { user_ids: b.user_ids });
    });
    return { ok: true };
  }

  async archive(user: AuthUser, id: string, reason: string) {
    requirePerm(user, P.LEAD_BULK);
    await loadScoped(this.db, user, 'lead', id);
    if (!reason) throw badRequest('Reason is required');
    await this.db.tx(async () => {
      await this.db.query('UPDATE leads SET archived_at = now(), updated_at = now() WHERE id = ?', [id]);
      await this.events.audit(user, 'lead', id, 'archived', null, null, reason);
    });
    return { ok: true };
  }

  /** Bulk actions, each applied per record with the same permission checks; partial failures are reported. */
  async bulk(user: AuthUser, body: any) {
    requirePerm(user, P.LEAD_BULK);
    const b = parse(
      z.object({
        ids: z.array(z.string().uuid()).min(1).max(500),
        action: z.enum(['assign', 'status', 'add_tag', 'next_task']),
        owner_id: z.string().uuid().nullable().optional(),
        status: z.enum(LIFECYCLE).optional(),
        reason: z.string().max(200).optional(),
        nurture_review_at: z.string().optional(),
        tag_id: z.string().uuid().optional(),
        task: z.object({ subject: z.string().min(2), due_at: z.coerce.date(), task_type: z.string().optional() }).optional(),
      }),
      body,
    );
    const results: any[] = [];
    for (const id of b.ids) {
      try {
        if (b.action === 'assign') await this.assign(user, id, b.owner_id ?? null, b.reason ?? 'Bulk assignment');
        else if (b.action === 'status') await this.changeStatus(user, id, { status: b.status, reason: b.reason, nurture_review_at: b.nurture_review_at });
        else if (b.action === 'add_tag') {
          await loadScoped(this.db, user, 'lead', id);
          await this.db.query('INSERT INTO lead_tags (lead_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [id, b.tag_id]);
        } else if (b.action === 'next_task') {
          await this.activities.createTask(user, {
            subject: b.task!.subject,
            due_at: b.task!.due_at,
            task_type: (b.task!.task_type as any) ?? 'follow_up',
            reference_type: 'lead',
            reference_id: id,
            priority: 'medium',
          });
        }
        results.push({ id, ok: true });
      } catch (e: any) {
        results.push({ id, ok: false, error: e?.response?.message ?? e.message, errors: e?.response?.errors ?? [] });
      }
    }
    return { total: results.length, succeeded: results.filter((r) => r.ok).length, results };
  }
}
