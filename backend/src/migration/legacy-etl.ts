import * as fs from 'fs';
import * as path from 'path';
import { Db } from '../db/db';
import { csvObjects, toCsv } from '../common/csv';
import { isValidEmail, normalizeEmail, normalizeOrg, normalizePhone, slugify, tzOffsetMinutes, uuid } from '../common/util';

/**
 * One-time ETL from a Frappe CRM / ERPNext export into this CRM.
 *
 * Frappe is only a *source*: export each DocType to CSV (Data Import Tool -> Export, "All
 * records", every column) into one folder, then:
 *   1. profile  - read-only data-quality report (counts, unmapped statuses/owners, bad emails,
 *                 duplicates). Nothing is written except the batch record.
 *   2. load     - idempotent load. Every created record is recorded in legacy_id_map, so a
 *                 re-run skips what is already migrated. Refuses to run while statuses are
 *                 unmapped unless --approve-unmapped is given (they then load as `new` /
 *                 first stage with the original value kept in legacy_status).
 *   3. rollback - deletes exactly the records a given load batch created.
 * No automation events are emitted for migrated data.
 */

export interface Mapping {
  legacy_system: string;
  timezone: string;
  default_currency: string;
  lead_status: Record<string, string>;
  deal_status: Record<string, string>;
  task_status: Record<string, string>;
  user_map: Record<string, string>;
  source_map: Record<string, string>;
}

export const DEFAULT_MAPPING: Mapping = {
  legacy_system: 'frappe_crm',
  timezone: 'Asia/Kolkata',
  default_currency: 'INR',
  lead_status: {
    New: 'new', Open: 'new', Contacted: 'attempting_contact', Replied: 'connected', Interested: 'connected',
    Nurture: 'nurture', Qualified: 'qualified', Opportunity: 'qualified', Unqualified: 'disqualified', Junk: 'disqualified',
    'Do Not Contact': 'disqualified', Converted: 'converted', 'Lost Quotation': 'disqualified',
  },
  deal_status: {
    Qualification: 'discovery_scheduled', 'Demo/Making': 'discovery_completed', 'Proposal/Quotation': 'proposal_sent',
    Negotiation: 'negotiation', 'Ready to Close': 'verbal_commitment', Won: 'won', Lost: 'lost',
  },
  task_status: { Backlog: 'open', Todo: 'open', 'In Progress': 'open', Done: 'done', Canceled: 'cancelled', Cancelled: 'cancelled' },
  user_map: {},
  source_map: {},
};

const FILES: Record<string, string[]> = {
  organizations: ['organizations.csv', 'CRM Organization.csv'],
  contacts: ['contacts.csv', 'Contact.csv'],
  leads: ['leads.csv', 'CRM Lead.csv'],
  deals: ['deals.csv', 'CRM Deal.csv'],
  tasks: ['tasks.csv', 'CRM Task.csv'],
  notes: ['notes.csv', 'FCRM Note.csv', 'CRM Note.csv'],
};

const REQUIRED: Record<string, string[]> = {
  organizations: ['name'],
  contacts: ['name'],
  leads: ['name', 'status'],
  deals: ['name', 'status'],
  tasks: ['name', 'title'],
  notes: ['name', 'reference_doctype', 'reference_docname'],
};

const DOCTYPE_ENTITY: Record<string, string> = { 'CRM Lead': 'lead', 'CRM Deal': 'deal', 'CRM Organization': 'organization', Contact: 'contact' };

type Rows = Record<string, Record<string, string>[]>;

export function loadMapping(dir: string, mappingPath?: string): Mapping {
  const p = mappingPath ?? path.join(dir, 'mapping.json');
  if (!fs.existsSync(p)) return DEFAULT_MAPPING;
  const custom = JSON.parse(fs.readFileSync(p, 'utf8'));
  return {
    ...DEFAULT_MAPPING,
    ...custom,
    lead_status: { ...DEFAULT_MAPPING.lead_status, ...(custom.lead_status ?? {}) },
    deal_status: { ...DEFAULT_MAPPING.deal_status, ...(custom.deal_status ?? {}) },
    task_status: { ...DEFAULT_MAPPING.task_status, ...(custom.task_status ?? {}) },
  };
}

export function readExport(dir: string): { rows: Rows; files: Record<string, string | null> } {
  const rows: Rows = {};
  const files: Record<string, string | null> = {};
  for (const [kind, names] of Object.entries(FILES)) {
    const found = names.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p)) ?? null;
    files[kind] = found;
    rows[kind] = found ? csvObjects(fs.readFileSync(found, 'utf8').replace(/^\uFEFF/, '')).rows.map(cleanRow) : [];
  }
  return { rows, files };
}

/** Frappe exports use labels or fieldnames as headers; normalise to snake_case fieldnames. */
function cleanRow(r: Record<string, string>) {
  const o: Record<string, string> = {};
  for (const [k, v] of Object.entries(r)) {
    const key = k.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    o[key === 'id' ? 'name' : key] = (v ?? '').trim();
  }
  return o;
}

const val = (r: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) if (r[k]) return r[k];
  return '';
};

function legacyDate(s: string, tz: string): Date | null {
  if (!s) return null;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/) ?? s.match(/^(\d{2})-(\d{2})-(\d{4})/);
  if (!m) return null;
  const [y, mo, d] = m[1].length === 4 ? [m[1], m[2], m[3]] : [m[3], m[2], m[1]];
  const asUtc = new Date(Date.UTC(+y, +mo - 1, +d, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
  return new Date(asUtc.getTime() - tzOffsetMinutes(asUtc, tz) * 60000);
}

const leadName = (r: Record<string, string>) =>
  val(r, 'lead_name') || [val(r, 'first_name'), val(r, 'last_name')].filter(Boolean).join(' ') || val(r, 'organization') || r.name;

function count<T>(xs: T[], key: (x: T) => string) {
  const m: Record<string, number> = {};
  for (const x of xs) {
    const k = key(x) || '(blank)';
    m[k] = (m[k] ?? 0) + 1;
  }
  return m;
}

export interface ProfileReport {
  files: Record<string, { path: string | null; rows: number; missing_columns: string[] }>;
  lead_statuses: Record<string, { count: number; maps_to: string | null }>;
  deal_statuses: Record<string, { count: number; maps_to: string | null }>;
  unmapped_statuses: { lead: string[]; deal: string[] };
  owners: Record<string, { count: number; maps_to: string | null }>;
  unmapped_owners: string[];
  sources: Record<string, { count: number; maps_to: string | null }>;
  data_quality: { invalid_emails: number; invalid_phones: number; leads_without_contact: number; duplicate_emails: number; duplicate_phones: number; deals_without_amount: number; orphan_notes: number; orphan_tasks: number };
  already_migrated: number;
  ready_to_load: boolean;
  blockers: string[];
}

export async function profile(db: Db, dir: string, mapping: Mapping): Promise<ProfileReport> {
  const { rows, files } = readExport(dir);
  const users = await db.query<any>('SELECT id, lower(email) AS email FROM users');
  const userByEmail = new Map(users.map((u) => [u.email, u.id]));
  const sources = await db.query<any>('SELECT id, name, slug FROM lead_sources');
  const report: ProfileReport = {
    files: {}, lead_statuses: {}, deal_statuses: {}, unmapped_statuses: { lead: [], deal: [] }, owners: {}, unmapped_owners: [], sources: {},
    data_quality: { invalid_emails: 0, invalid_phones: 0, leads_without_contact: 0, duplicate_emails: 0, duplicate_phones: 0, deals_without_amount: 0, orphan_notes: 0, orphan_tasks: 0 },
    already_migrated: 0, ready_to_load: false, blockers: [],
  };
  for (const kind of Object.keys(FILES)) {
    const cols = rows[kind][0] ? Object.keys(rows[kind][0]) : [];
    report.files[kind] = { path: files[kind], rows: rows[kind].length, missing_columns: rows[kind].length ? REQUIRED[kind].filter((c) => !cols.includes(c)) : [] };
    if (report.files[kind].missing_columns.length) report.blockers.push(`${kind}: missing required column(s) ${report.files[kind].missing_columns.join(', ')}`);
  }
  if (!rows.leads.length && !rows.deals.length && !rows.organizations.length) report.blockers.push('No leads, deals or organizations found in the export folder');

  for (const [st, n] of Object.entries(count(rows.leads, (r) => r.status))) {
    const to = mapping.lead_status[st] ?? null;
    report.lead_statuses[st] = { count: n, maps_to: to };
    if (!to) report.unmapped_statuses.lead.push(st);
  }
  for (const [st, n] of Object.entries(count(rows.deals, (r) => r.status))) {
    const to = mapping.deal_status[st] ?? null;
    report.deal_statuses[st] = { count: n, maps_to: to };
    if (!to) report.unmapped_statuses.deal.push(st);
  }
  if (report.unmapped_statuses.lead.length || report.unmapped_statuses.deal.length) {
    report.blockers.push(`Unmapped statuses (add them to mapping.json or load with --approve-unmapped): ${[...report.unmapped_statuses.lead.map((s) => `lead "${s}"`), ...report.unmapped_statuses.deal.map((s) => `deal "${s}"`)].join(', ')}`);
  }
  const ownerKeys = [
    ...rows.leads.map((r) => val(r, 'lead_owner', 'owner')),
    ...rows.deals.map((r) => val(r, 'deal_owner', 'owner')),
    ...rows.tasks.map((r) => val(r, 'assigned_to', 'owner')),
  ];
  for (const [o, n] of Object.entries(count(ownerKeys, (x) => x.toLowerCase()))) {
    if (o === '(blank)') continue;
    const to = resolveUser(o, mapping, userByEmail);
    report.owners[o] = { count: n, maps_to: to };
    if (!to) report.unmapped_owners.push(o);
  }
  for (const [s, n] of Object.entries(count(rows.leads, (r) => val(r, 'source')))) {
    if (s === '(blank)') continue;
    const src = resolveSource(s, mapping, sources);
    report.sources[s] = { count: n, maps_to: src?.name ?? null };
  }
  const emails = new Map<string, number>();
  const phones = new Map<string, number>();
  for (const r of rows.leads) {
    const e = val(r, 'email', 'email_id');
    const p = val(r, 'mobile_no', 'phone');
    if (e && !isValidEmail(e)) report.data_quality.invalid_emails++;
    if (p && !normalizePhone(p)) report.data_quality.invalid_phones++;
    if (!e && !p) report.data_quality.leads_without_contact++;
    const ne = normalizeEmail(e);
    const np = normalizePhone(p);
    if (ne) emails.set(ne, (emails.get(ne) ?? 0) + 1);
    if (np) phones.set(np, (phones.get(np) ?? 0) + 1);
  }
  report.data_quality.duplicate_emails = [...emails.values()].filter((n) => n > 1).length;
  report.data_quality.duplicate_phones = [...phones.values()].filter((n) => n > 1).length;
  report.data_quality.deals_without_amount = rows.deals.filter((r) => !val(r, 'deal_value', 'annual_revenue', 'amount')).length;
  const known = new Set([...rows.leads, ...rows.deals, ...rows.organizations, ...rows.contacts].map((r) => r.name));
  report.data_quality.orphan_notes = rows.notes.filter((r) => !known.has(r.reference_docname)).length;
  report.data_quality.orphan_tasks = rows.tasks.filter((r) => r.reference_docname && !known.has(r.reference_docname)).length;
  report.already_migrated = (await db.one<any>('SELECT count(*)::int AS n FROM legacy_id_map WHERE legacy_system = ?', [mapping.legacy_system]))?.n ?? 0;
  report.ready_to_load = report.blockers.length === 0;
  return report;
}

function resolveUser(legacy: string, mapping: Mapping, userByEmail: Map<string, string>): string | null {
  if (!legacy) return null;
  const target = (mapping.user_map[legacy] ?? mapping.user_map[legacy.toLowerCase()] ?? legacy).toLowerCase();
  return userByEmail.get(target) ?? null;
}

function resolveSource(legacy: string, mapping: Mapping, sources: any[]) {
  if (!legacy) return null;
  const target = mapping.source_map[legacy] ?? legacy;
  const slug = slugify(target);
  return sources.find((s) => s.slug === slug || s.name.toLowerCase() === target.toLowerCase()) ?? null;
}

export async function startBatch(db: Db, mode: 'profile' | 'load', source: string) {
  const id = uuid();
  await db.query(`INSERT INTO migration_batches (id, source, mode, status) VALUES (?, ?, ?, 'running')`, [id, source, mode]);
  return id;
}

export async function finishBatch(db: Db, id: string, status: string, stats: any, report: any) {
  await db.query('UPDATE migration_batches SET status = ?, stats = ?, report = ?, finished_at = now() WHERE id = ?', [status, stats, report, id]);
}

export async function runProfile(db: Db, dir: string, mapping: Mapping) {
  const batchId = await startBatch(db, 'profile', path.resolve(dir));
  const report = await profile(db, dir, mapping);
  await finishBatch(db, batchId, report.ready_to_load ? 'ready' : 'blocked', { files: report.files }, report);
  return { batch_id: batchId, report };
}

export async function runLoad(db: Db, dir: string, mapping: Mapping, opts: { approveUnmapped?: boolean; log?: (s: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  const report = await profile(db, dir, mapping);
  const hardBlockers = report.blockers.filter((b) => !b.startsWith('Unmapped statuses'));
  if (hardBlockers.length) throw new Error(`Export is not loadable:\n- ${hardBlockers.join('\n- ')}`);
  if (!opts.approveUnmapped && (report.unmapped_statuses.lead.length || report.unmapped_statuses.deal.length)) {
    throw new Error(`Refusing to load: ${report.blockers.find((b) => b.startsWith('Unmapped statuses'))}`);
  }
  const { rows } = readExport(dir);
  const batchId = await startBatch(db, 'load', path.resolve(dir));
  const sys = mapping.legacy_system;
  const tz = mapping.timezone;
  const stats: Record<string, { created: number; skipped: number; failed: number }> = {};
  const errors: Array<{ doctype: string; legacy_id: string; error: string }> = [];
  const users = await db.query<any>('SELECT id, lower(email) AS email FROM users');
  const userByEmail = new Map(users.map((u) => [u.email, u.id]));
  const sources = await db.query<any>('SELECT id, name, slug FROM lead_sources');
  const pipeline = await db.one<any>('SELECT id FROM pipelines WHERE is_default ORDER BY created_at LIMIT 1');
  if (!pipeline) throw new Error('No default pipeline: run migrations and seed first');
  const stages = await db.query<any>('SELECT id, slug, probability, is_won, is_lost FROM deal_stages WHERE pipeline_id = ? ORDER BY sort', [pipeline.id]);
  const stageBySlug = new Map(stages.map((s) => [s.slug, s]));
  const owner = (r: Record<string, string>, ...keys: string[]) => resolveUser(val(r, ...keys).toLowerCase(), mapping, userByEmail);

  const idMap = new Map<string, { type: string; id: string }>();
  for (const m of await db.query<any>('SELECT legacy_doctype, legacy_id, entity_type, entity_id FROM legacy_id_map WHERE legacy_system = ?', [sys])) {
    idMap.set(`${m.legacy_doctype}:${m.legacy_id}`, { type: m.entity_type, id: m.entity_id });
  }
  const lookup = (doctype: string, legacyId: string) => (legacyId ? idMap.get(`${doctype}:${legacyId}`) ?? null : null);

  async function each(kind: string, doctype: string, entity: string, list: Record<string, string>[], insert: (r: Record<string, string>) => Promise<string>) {
    stats[kind] = { created: 0, skipped: 0, failed: 0 };
    for (const r of list) {
      if (!r.name) continue;
      if (idMap.has(`${doctype}:${r.name}`)) {
        stats[kind].skipped++;
        continue;
      }
      try {
        const newId = await db.tx(async () => {
          const id = await insert(r);
          await db.query(
            'INSERT INTO legacy_id_map (id, batch_id, legacy_system, legacy_doctype, legacy_id, entity_type, entity_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [uuid(), batchId, sys, doctype, r.name, entity, id],
          );
          return id;
        });
        idMap.set(`${doctype}:${r.name}`, { type: entity, id: newId });
        stats[kind].created++;
      } catch (e: any) {
        stats[kind].failed++;
        errors.push({ doctype, legacy_id: r.name, error: String(e?.message ?? e).slice(0, 500) });
      }
    }
    log(`${kind}: ${stats[kind].created} created, ${stats[kind].skipped} already migrated, ${stats[kind].failed} failed`);
  }

  await each('organizations', 'CRM Organization', 'organization', rows.organizations, async (r) => {
    const id = uuid();
    const name = val(r, 'organization_name') || r.name;
    await db.query(
      `INSERT INTO organizations (id, company_name, name_normalized, website, industry, size_band, region, legacy_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, now()))`,
      [id, name, normalizeOrg(name) ?? name.toLowerCase(), val(r, 'website') || null, val(r, 'industry') || null, val(r, 'no_of_employees') || null, val(r, 'territory') || null, r.name, legacyDate(val(r, 'creation'), tz)],
    );
    return id;
  });

  const orgId = (legacyOrg: string) => lookup('CRM Organization', legacyOrg)?.id ?? null;

  await each('contacts', 'Contact', 'contact', rows.contacts, async (r) => {
    const id = uuid();
    const email = val(r, 'email_id', 'email');
    const phone = val(r, 'mobile_no', 'phone');
    const full = [val(r, 'first_name'), val(r, 'last_name')].filter(Boolean).join(' ') || val(r, 'full_name') || r.name;
    await db.query(
      `INSERT INTO contacts (id, full_name, email, email_normalized, phone_raw, phone_normalized, designation, organization_id, legacy_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, now()))`,
      [id, full, email || null, normalizeEmail(email), phone || null, normalizePhone(phone), val(r, 'designation') || null, orgId(val(r, 'company_name', 'organization')), r.name, legacyDate(val(r, 'creation'), tz)],
    );
    return id;
  });

  await each('leads', 'CRM Lead', 'lead', rows.leads, async (r) => {
    const id = uuid();
    const email = val(r, 'email', 'email_id');
    const phone = val(r, 'mobile_no', 'phone');
    const company = val(r, 'organization', 'company_name');
    const status = mapping.lead_status[r.status] ?? 'new';
    const created = legacyDate(val(r, 'creation'), tz);
    const src = resolveSource(val(r, 'source'), mapping, sources);
    const ne = isValidEmail(email) ? normalizeEmail(email) : null;
    const np = normalizePhone(phone);
    const dup = ne || np
      ? await db.one<any>(
          `SELECT id FROM leads WHERE merged_into_id IS NULL AND legacy_id IS NULL AND ((?::text IS NOT NULL AND email_normalized = ?) OR (?::text IS NOT NULL AND phone_normalized = ?)) LIMIT 1`,
          [ne, ne, np, np],
        )
      : null;
    await db.query(
      `INSERT INTO leads (id, full_name, email, email_normalized, phone_raw, phone_normalized, company_name, company_normalized, designation, organization_id,
          source_id, source_detail, channel, owner_id, lifecycle_status, region, message, disqualification_reason, possible_duplicate_of,
          legacy_id, legacy_status, created_at, updated_at, last_activity_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'legacy', ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, now()), COALESCE(?, now()), NULL)`,
      [
        id, leadName(r), email || null, ne, phone || null, np, company || null, normalizeOrg(company), val(r, 'job_title', 'designation') || null,
        orgId(company), src?.id ?? null, src ? null : val(r, 'source') || null, owner(r, 'lead_owner', 'owner'), status,
        val(r, 'territory') || null, val(r, 'notes', 'description') || null, status === 'disqualified' ? `legacy: ${r.status}` : null, dup?.id ?? null,
        r.name, r.status || null, created, legacyDate(val(r, 'modified'), tz),
      ],
    );
    return id;
  });

  await each('deals', 'CRM Deal', 'deal', rows.deals, async (r) => {
    const id = uuid();
    const slug = mapping.deal_status[r.status] ?? 'discovery_scheduled';
    const stage = stageBySlug.get(slug) ?? stages[0];
    const lead = lookup('CRM Lead', val(r, 'lead'));
    const org = orgId(val(r, 'organization'));
    const amountRaw = val(r, 'deal_value', 'annual_revenue', 'amount').replace(/[^0-9.-]/g, '');
    const amount = amountRaw ? Number(amountRaw) : null;
    const created = legacyDate(val(r, 'creation'), tz);
    const closed = stage.is_won || stage.is_lost ? legacyDate(val(r, 'closed_date', 'close_date', 'modified'), tz) ?? created ?? new Date() : null;
    const probRaw = val(r, 'probability');
    const title = val(r, 'deal_name', 'title') || `${val(r, 'organization') || 'Deal'} - ${r.name}`;
    const expected = legacyDate(val(r, 'expected_closure_date', 'expected_close_date'), tz);
    await db.query(
      `INSERT INTO deals (id, title, lead_id, organization_id, pipeline_id, stage_id, owner_id, amount, currency, probability, probability_override, expected_close_at,
          stage_entered_at, outcome, closed_at, final_value, win_evidence, loss_reason, loss_notes, legacy_id, legacy_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, now()), ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, now()), COALESCE(?, now()))`,
      [
        id, title, lead?.id ?? null, org, pipeline.id, stage.id, owner(r, 'deal_owner', 'owner'), amount, val(r, 'currency') || mapping.default_currency,
        probRaw ? Number(probRaw) : stage.probability, !!probRaw && Number(probRaw) !== Number(stage.probability), expected ? expected.toISOString().slice(0, 10) : null,
        legacyDate(val(r, 'modified'), tz) ?? created, stage.is_won ? 'won' : stage.is_lost ? 'lost' : 'open', closed, stage.is_won ? amount : null,
        stage.is_won ? 'legacy_import' : null, stage.is_lost ? val(r, 'lost_reason') || 'legacy_unspecified' : null, stage.is_lost ? val(r, 'lost_notes') || null : null,
        r.name, r.status || null, created, legacyDate(val(r, 'modified'), tz),
      ],
    );
    if (lead) {
      await db.query(
        `UPDATE leads SET lifecycle_status = 'converted', converted_deal_id = ?, converted_at = COALESCE(converted_at, ?) WHERE id = ? AND converted_deal_id IS NULL`,
        [id, created ?? new Date(), lead.id],
      );
    }
    return id;
  });

  const refOf = (r: Record<string, string>) => {
    const doctype = val(r, 'reference_doctype');
    const m = lookup(doctype, val(r, 'reference_docname'));
    return m && DOCTYPE_ENTITY[doctype] ? m : null;
  };

  await each('tasks', 'CRM Task', 'task', rows.tasks, async (r) => {
    const id = uuid();
    const ref = refOf(r);
    const status = mapping.task_status[val(r, 'status')] ?? 'open';
    const prio = ({ low: 'low', medium: 'medium', high: 'high', urgent: 'urgent' } as any)[val(r, 'priority').toLowerCase()] ?? 'medium';
    await db.query(
      `INSERT INTO tasks (id, subject, description, task_type, reference_type, reference_id, owner_id, due_at, status, priority, completed_at, source, legacy_id, created_at)
       VALUES (?, ?, ?, 'follow_up', ?, ?, ?, ?, ?, ?, ?, 'migration', ?, COALESCE(?, now()))`,
      [
        id, val(r, 'title').slice(0, 300), val(r, 'description') || null, ref?.type ?? null, ref?.id ?? null, owner(r, 'assigned_to', 'owner'),
        legacyDate(val(r, 'due_date'), tz), status, prio, status === 'done' ? legacyDate(val(r, 'modified'), tz) ?? new Date() : null, r.name, legacyDate(val(r, 'creation'), tz),
      ],
    );
    return id;
  });

  await each('notes', 'FCRM Note', 'activity', rows.notes, async (r) => {
    const ref = refOf(r);
    if (!ref) throw new Error(`Referenced ${val(r, 'reference_doctype')} ${val(r, 'reference_docname')} was not migrated`);
    const id = uuid();
    const at = legacyDate(val(r, 'creation'), tz) ?? new Date();
    await db.query(
      `INSERT INTO activities (id, activity_type, is_sales_activity, direction, subject, body, occurred_at, actor_id, actor_kind, reference_type, reference_id, meta, legacy_id)
       VALUES (?, 'note', FALSE, 'internal', ?, ?, ?, ?, 'system', ?, ?, ?, ?)`,
      [id, val(r, 'title') || 'Legacy note', stripHtml(val(r, 'content')), at, resolveUser(val(r, 'owner').toLowerCase(), mapping, userByEmail), ref.type, ref.id, { source: 'legacy_migration' }, r.name],
    );
    return id;
  });

  // Recompute last activity from migrated notes so dashboards and follow-up views make sense.
  await db.query(
    `UPDATE leads l SET last_activity_at = a.mx FROM (SELECT reference_id, max(occurred_at) mx FROM activities WHERE reference_type = 'lead' GROUP BY reference_id) a
      WHERE a.reference_id = l.id AND l.legacy_id IS NOT NULL AND l.last_activity_at IS NULL`,
  );
  const status = errors.length ? 'completed_with_errors' : 'completed';
  await finishBatch(db, batchId, status, stats, { errors: errors.slice(0, 1000), approved_unmapped: !!opts.approveUnmapped, unmapped_statuses: report.unmapped_statuses, unmapped_owners: report.unmapped_owners });
  await db.query(
    `INSERT INTO audit_logs (id, actor_kind, entity_type, entity_id, action, after_json) VALUES (?, 'system', 'migration_batch', ?, 'loaded', ?)`,
    [uuid(), batchId, { stats, errors: errors.length }],
  ).catch(() => undefined);
  return { batch_id: batchId, status, stats, errors };
}

/** Remove exactly what one load batch created (reverse dependency order). */
export async function rollbackBatch(db: Db, batchId: string) {
  const batch = await db.one<any>('SELECT * FROM migration_batches WHERE id = ?', [batchId]);
  if (!batch) throw new Error('Batch not found');
  if (batch.mode !== 'load') throw new Error('Only load batches can be rolled back');
  if (batch.status === 'rolled_back') throw new Error('Batch already rolled back');
  const removed: Record<string, number> = {};
  await db.tx(async () => {
    const order: Array<[string, string]> = [['activity', 'activities'], ['task', 'tasks'], ['deal', 'deals'], ['lead', 'leads'], ['contact', 'contacts'], ['organization', 'organizations']];
    for (const [entity, table] of order) {
      const ids = (await db.query<any>('SELECT entity_id FROM legacy_id_map WHERE batch_id = ? AND entity_type = ?', [batchId, entity])).map((r) => r.entity_id);
      if (!ids.length) continue;
      if (entity === 'deal') {
        await db.query('UPDATE leads SET converted_deal_id = NULL WHERE converted_deal_id = ANY(?::uuid[])', [ids]);
        for (const t of ['deal_stage_history', 'deal_stakeholders', 'proposals']) await db.query(`DELETE FROM ${t} WHERE deal_id = ANY(?::uuid[])`, [ids]).catch(() => undefined);
      }
      if (entity === 'lead') {
        await db.query('UPDATE leads SET possible_duplicate_of = NULL WHERE possible_duplicate_of = ANY(?::uuid[])', [ids]);
        await db.query('DELETE FROM lead_tags WHERE lead_id = ANY(?::uuid[])', [ids]);
        await db.query('DELETE FROM lead_assignment_history WHERE lead_id = ANY(?::uuid[])', [ids]);
      }
      if (['lead', 'deal', 'contact', 'organization'].includes(entity)) {
        await db.query('DELETE FROM activity_links WHERE reference_type = ? AND reference_id = ANY(?::uuid[])', [entity, ids]);
        await db.query('DELETE FROM activities WHERE reference_type = ? AND reference_id = ANY(?::uuid[])', [entity, ids]);
        await db.query('DELETE FROM tasks WHERE reference_type = ? AND reference_id = ANY(?::uuid[])', [entity, ids]);
      }
      const r = await db.query<any>(`DELETE FROM ${table} WHERE id = ANY(?::uuid[]) RETURNING id`, [ids]);
      removed[entity] = r.length;
    }
    await db.query('DELETE FROM legacy_id_map WHERE batch_id = ?', [batchId]);
    await db.query(`UPDATE migration_batches SET status = 'rolled_back', report = report || ? WHERE id = ?`, [{ rolled_back_at: new Date().toISOString(), removed }, batchId]);
  });
  return { batch_id: batchId, removed };
}

function stripHtml(s: string) {
  return s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim() || null;
}

/** Write a small synthetic Frappe-style export so the ETL can be exercised end to end. */
export function writeSampleExport(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const owners = ['swedha@crm.local', 'rahul@crm.local', 'old.rep@frappe.example'];
  const orgs = ['Acme Textiles', 'Bluewave Logistics', 'Citrine Health', 'Deccan Foods', 'Everest Realty', 'Fintrack Advisors'];
  const organizations = orgs.map((o, i) => ({ name: o, organization_name: o, website: `https://${slugify(o)}.example`, industry: ['Manufacturing', 'Logistics', 'Healthcare', 'FMCG', 'Real Estate', 'Finance'][i], no_of_employees: ['51-200', '11-50', '201-500', '51-200', '11-50', '1-10'][i], territory: 'India', creation: `2025-0${(i % 9) + 1}-10 11:00:00` }));
  const statuses = ['New', 'Contacted', 'Qualified', 'Nurture', 'Unqualified', 'Junk', 'Contacted', 'New'];
  const sources = ['Website', 'Referral', 'LinkedIn', 'Cold Calling', 'Exhibition'];
  const first = ['Asha', 'Vikram', 'Neha', 'Rohan', 'Priya', 'Arjun', 'Kavya', 'Sanjay', 'Meera', 'Imran', 'Divya', 'Karan', 'Ritu', 'Manoj', 'Sneha', 'Aditya', 'Pooja', 'Rahul', 'Ananya', 'Varun'];
  const leads = first.map((f, i) => ({
    name: `CRM-LEAD-2025-${String(i + 1).padStart(5, '0')}`,
    first_name: f, last_name: ['Iyer', 'Shah', 'Rao', 'Mehta', 'Nair'][i % 5],
    email: i === 7 ? 'not-an-email' : `${f.toLowerCase()}.${i}@${slugify(orgs[i % orgs.length])}.example`,
    mobile_no: `+91 98${String(40000000 + i * 7919).slice(0, 8)}`,
    organization: orgs[i % orgs.length], job_title: ['Founder', 'Operations Manager', 'CTO', 'Director', 'Analyst'][i % 5],
    status: i < 6 ? 'Qualified' : statuses[i % statuses.length], source: sources[i % sources.length], lead_owner: owners[i % owners.length],
    territory: 'India', creation: `2025-${String((i % 11) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')} 10:30:00`, modified: '2025-12-01 09:00:00',
  }));
  const dealStatuses = ['Qualification', 'Demo/Making', 'Proposal/Quotation', 'Negotiation', 'Ready to Close', 'Won', 'Lost', 'Proposal/Quotation'];
  const deals = dealStatuses.map((s, i) => ({
    name: `CRM-DEAL-2025-${String(i + 1).padStart(5, '0')}`, organization: orgs[i % orgs.length], lead: i < 6 ? leads[i].name : '',
    status: s, deal_owner: owners[i % 2], deal_value: String(150000 + i * 85000), currency: 'INR', probability: '',
    expected_closure_date: `2026-0${(i % 6) + 1}-28`, lost_reason: s === 'Lost' ? 'Budget' : '', creation: `2025-0${(i % 9) + 1}-15 12:00:00`, modified: '2025-12-10 12:00:00',
  }));
  const contacts = leads.slice(0, 10).map((l, i) => ({ name: `CONTACT-${i + 1}`, first_name: l.first_name, last_name: l.last_name, email_id: l.email, mobile_no: l.mobile_no, company_name: l.organization, designation: l.job_title, creation: l.creation }));
  const tasks = Array.from({ length: 10 }, (_, i) => ({
    name: `CRM-TASK-${i + 1}`, title: ['Call back', 'Send brochure', 'Schedule demo', 'Share proposal', 'Follow up on quote'][i % 5],
    description: 'Migrated from Frappe', status: ['Todo', 'Done', 'Backlog', 'In Progress', 'Canceled'][i % 5], priority: ['Low', 'Medium', 'High'][i % 3],
    due_date: `2026-01-${String(i + 5).padStart(2, '0')}`, assigned_to: owners[i % 2],
    reference_doctype: i % 2 ? 'CRM Deal' : 'CRM Lead', reference_docname: i % 2 ? deals[i % deals.length].name : leads[i].name, creation: '2025-12-15 10:00:00',
  }));
  const notes = Array.from({ length: 12 }, (_, i) => ({
    name: `NOTE-${i + 1}`, title: 'Call notes', content: `<p>Spoke with the client about requirement #${i + 1}.</p><p>Asked for pricing.</p>`,
    reference_doctype: i % 3 === 0 ? 'CRM Deal' : 'CRM Lead', reference_docname: i % 3 === 0 ? deals[i % deals.length].name : leads[i].name,
    owner: owners[i % 2], creation: `2025-11-${String(i + 1).padStart(2, '0')} 16:00:00`,
  }));
  const write = (file: string, rows: any[]) => fs.writeFileSync(path.join(dir, file), toCsv(rows, Object.keys(rows[0])));
  write('organizations.csv', organizations);
  write('contacts.csv', contacts);
  write('leads.csv', leads);
  write('deals.csv', deals);
  write('tasks.csv', tasks);
  write('notes.csv', notes);
  fs.writeFileSync(
    path.join(dir, 'mapping.json'),
    JSON.stringify({ legacy_system: 'frappe_crm', timezone: 'Asia/Kolkata', user_map: { 'old.rep@frappe.example': 'manager@crm.local' }, source_map: { 'Cold Calling': 'Outbound' }, lead_status: {}, deal_status: {} }, null, 2),
  );
  return dir;
}
