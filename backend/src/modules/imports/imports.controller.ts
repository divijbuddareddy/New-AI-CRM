import { Body, Controller, Get, HttpCode, Param, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm, can, systemUser } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, notFound, parse } from '../../common/http';
import { csvObjects, toCsv } from '../../common/csv';
import { normalizeEmail, normalizePhone, uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { ActivitiesService } from '../activities/activities.service';
import { DealsService } from '../deals/deals.service';
import { LEAD_FIELDS_FOR_IMPORT } from './import-fields';
import { LeadsService } from '../leads/leads.service';

const MAX_ROWS = 5000;

@ApiTags('imports')
@Controller()
export class ImportsController {
  constructor(
    private db: Db,
    private leads: LeadsService,
    private deals: DealsService,
    private activities: ActivitiesService,
    private events: EventsService,
  ) {}

  @Get('imports/fields')
  @RequirePerm(P.DATA_IMPORT)
  fields() {
    return LEAD_FIELDS_FOR_IMPORT;
  }

  @Get('imports')
  @RequirePerm(P.DATA_IMPORT)
  list() {
    return this.db.query(
      `SELECT i.id, i.entity, i.filename, i.status, i.total_rows, i.ok_rows, i.error_rows, i.created_at, i.committed_at, i.rolled_back_at, u.full_name AS created_by_name
         FROM imports i LEFT JOIN users u ON u.id = i.created_by ORDER BY i.created_at DESC LIMIT 100`,
    );
  }

  /** Step 1: upload + field mapping -> validation preview with per-row errors and duplicate flags. Nothing is written to CRM tables. */
  @Post('imports/leads/preview')
  @RequirePerm(P.DATA_IMPORT)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  async preview(@CurrentUser() u: AuthUser, @UploadedFile() file: any, @Body() body: any) {
    const text = file ? file.buffer.toString('utf8') : body?.csv;
    if (!text) throw badRequest('Upload a CSV file (field "file") or provide "csv" text');
    const { headers, rows } = csvObjects(text);
    if (!rows.length) throw badRequest('The file has no data rows');
    if (rows.length > MAX_ROWS) throw badRequest(`Maximum ${MAX_ROWS} rows per import`);
    let mapping: Record<string, string> = {};
    try {
      mapping = typeof body?.mapping === 'string' ? JSON.parse(body.mapping) : body?.mapping ?? {};
    } catch {
      throw badRequest('mapping must be JSON: { "CSV column": "crm_field" }');
    }
    if (!Object.keys(mapping).length) mapping = autoMap(headers);
    const ref = await this.referenceData();
    const seenEmail = new Map<string, number>();
    const seenPhone = new Map<string, number>();
    const errors: any[] = [];
    const prepared: any[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const v: any = {};
      for (const [col, field] of Object.entries(mapping)) if (field && r[col] !== undefined) v[field] = r[col];
      const rowErrors: string[] = [];
      const warnings: string[] = [];
      if (!v.full_name || v.full_name.length < 2) rowErrors.push('full_name is required');
      const email = v.email ? normalizeEmail(v.email) : null;
      if (v.email && !email) rowErrors.push(`invalid email "${v.email}"`);
      const phone = v.phone ? normalizePhone(v.phone) : null;
      if (v.phone && !phone) rowErrors.push(`invalid phone "${v.phone}"`);
      if (!email && !phone) rowErrors.push('email or phone is required');
      const lead: any = {
        full_name: v.full_name,
        email: email ? v.email : null,
        phone: phone ? v.phone : null,
        company_name: v.company_name || null,
        designation: v.designation || null,
        message: v.message || null,
        region: v.region || null,
        source_detail: v.source_detail || null,
        priority: ['low', 'medium', 'high', 'urgent'].includes((v.priority ?? '').toLowerCase()) ? v.priority.toLowerCase() : undefined,
        consent_status: ['opt_in', 'opt_out'].includes((v.consent_status ?? '').toLowerCase()) ? v.consent_status.toLowerCase() : 'unknown',
        qualification: {},
      };
      if (v.source) {
        lead.source_id = ref.sources.get(v.source.toLowerCase());
        if (!lead.source_id) rowErrors.push(`unknown source "${v.source}"`);
      } else lead.source_id = ref.sources.get('import');
      if (!v.campaign_source) rowErrors.push('campaign channel is required (email, whatsapp or linkedin)');
      else {
        const channel = v.campaign_source.trim().toLowerCase();
        if (['email', 'whatsapp', 'linkedin'].includes(channel)) lead.campaign_source = channel;
        else rowErrors.push(`unknown campaign channel "${v.campaign_source}" (use email, whatsapp or linkedin)`);
      }
      if (v.service) {
        lead.service_category_id = ref.services.get(v.service.toLowerCase());
        if (!lead.service_category_id) rowErrors.push(`unknown service "${v.service}"`);
      }
      if (v.campaign) {
        lead.campaign_id = ref.campaigns.get(v.campaign.toLowerCase());
        if (!lead.campaign_id) warnings.push(`unknown campaign "${v.campaign}" (ignored)`);
      }
      if (v.owner_email) {
        lead.owner_id = ref.users.get(v.owner_email.toLowerCase());
        if (!lead.owner_id) rowErrors.push(`unknown owner "${v.owner_email}"`);
      }
      for (const k of ['problem', 'timeline', 'budget_range', 'decision_maker', 'urgency']) if (v[k]) lead.qualification[k] = v[k];
      if (email) {
        if (seenEmail.has(email)) warnings.push(`duplicate email within file (row ${seenEmail.get(email)! + 2})`);
        seenEmail.set(email, i);
      }
      if (phone) {
        if (seenPhone.has(phone)) warnings.push(`duplicate phone within file (row ${seenPhone.get(phone)! + 2})`);
        seenPhone.set(phone, i);
      }
      let duplicates: any[] = [];
      if (!rowErrors.length) {
        duplicates = await this.leads.findDuplicates(u, lead);
        if (duplicates.length) warnings.push(`possible duplicate of existing record (${duplicates.map((d) => d.match.join('/')).join(', ')})`);
      }
      if (rowErrors.length) errors.push({ row: i + 2, errors: rowErrors });
      prepared.push({ row: i + 2, lead, errors: rowErrors, warnings, duplicate: duplicates.length > 0 });
    }
    const id = uuid();
    await this.db.query(
      `INSERT INTO imports (id, entity, filename, status, mapping, total_rows, ok_rows, error_rows, errors, rows_data, created_by)
       VALUES (?, 'lead', ?, 'previewed', ?, ?, ?, ?, ?, ?, ?)`,
      [id, file?.originalname ?? 'pasted.csv', mapping, rows.length, rows.length - errors.length, errors.length, JSON.stringify(errors), JSON.stringify(prepared), u.id],
    );
    return {
      import_id: id,
      headers,
      mapping,
      total_rows: rows.length,
      valid_rows: rows.length - errors.length,
      error_rows: errors.length,
      duplicate_rows: prepared.filter((p) => p.duplicate).length,
      preview: prepared.slice(0, 50),
    };
  }

  /** Step 2: commit valid rows. Duplicate rows are skipped unless include_duplicates (then they are flagged for review). */
  @Post('imports/:id/commit')
  @HttpCode(200)
  @RequirePerm(P.DATA_IMPORT)
  async commit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(z.object({ include_duplicates: z.boolean().default(false), run_automations: z.boolean().default(false) }), body ?? {});
    const imp = await this.db.one<any>('SELECT * FROM imports WHERE id = ?', [id]);
    if (!imp) throw notFound('Import');
    if (imp.status !== 'previewed') throw badRequest(`Import is already ${imp.status}`);
    const created: string[] = [];
    const failures: any[] = [];
    let skipped = 0;
    for (const p of imp.rows_data ?? []) {
      if (p.errors.length) continue;
      if (p.duplicate && !b.include_duplicates) {
        skipped++;
        continue;
      }
      try {
        const lead = await this.leads.create(u, { ...p.lead, confirm_not_duplicate: false }, { via: 'import', suppressAutomation: !b.run_automations });
        created.push(lead.id);
      } catch (e: any) {
        failures.push({ row: p.row, error: e?.response?.message ?? e.message });
      }
    }
    await this.db.tx(async () => {
      await this.db.query(`UPDATE imports SET status = 'committed', committed_at = now(), created_ids = ?, rows_data = NULL, errors = ? WHERE id = ?`, [
        JSON.stringify(created), JSON.stringify([...(imp.errors ?? []), ...failures]), id,
      ]);
      await this.events.audit(u, 'import', id, 'committed', null, { created: created.length, skipped_duplicates: skipped, failed: failures.length });
    });
    return { created: created.length, skipped_duplicates: skipped, failed: failures };
  }

  /** Roll back an import: soft-archives leads it created that have no human activity since. */
  @Post('imports/:id/rollback')
  @HttpCode(200)
  @RequirePerm(P.DATA_IMPORT)
  async rollback(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const imp = await this.db.one<any>('SELECT * FROM imports WHERE id = ?', [id]);
    if (!imp) throw notFound('Import');
    if (imp.status !== 'committed') throw badRequest('Only committed imports can be rolled back');
    const ids: string[] = imp.created_ids ?? [];
    const keep = await this.db.query<any>(
      `SELECT DISTINCT reference_id FROM activities WHERE reference_type = 'lead' AND reference_id = ANY(?::uuid[]) AND is_sales_activity`,
      [ids],
    );
    const keepSet = new Set(keep.map((k) => k.reference_id));
    const archive = ids.filter((x) => !keepSet.has(x));
    await this.db.tx(async () => {
      if (archive.length) {
        await this.db.query(`UPDATE leads SET archived_at = now() WHERE id = ANY(?::uuid[])`, [archive]);
        await this.db.query(`UPDATE tasks SET status = 'cancelled' WHERE reference_type = 'lead' AND reference_id = ANY(?::uuid[]) AND status = 'open'`, [archive]);
      }
      await this.db.query(`UPDATE imports SET status = 'rolled_back', rolled_back_at = now() WHERE id = ?`, [id]);
      await this.events.audit(u, 'import', id, 'rolled_back', null, { archived: archive.length, kept_with_activity: keepSet.size });
    });
    return { archived: archive.length, kept_because_worked: keepSet.size };
  }

  @Get('imports/:id/errors.csv')
  @RequirePerm(P.DATA_IMPORT)
  async errorReport(@Param('id') id: string, @Res() res: any) {
    const imp = await this.db.one<any>('SELECT errors FROM imports WHERE id = ?', [id]);
    if (!imp) throw notFound('Import');
    const rows = (imp.errors ?? []).map((e: any) => ({ row: e.row, errors: (e.errors ?? [e.error]).join('; ') }));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="import-${id.slice(0, 8)}-errors.csv"`);
    res.send(toCsv(rows, ['row', 'errors']));
  }

  @Get('imports/template.csv')
  @RequirePerm(P.DATA_IMPORT)
  template(@Res() res: any) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="lead-import-template.csv"');
    res.send(toCsv([{ full_name: 'Jane Example', email: 'jane@example.com', phone: '9876543210', company_name: 'Example Pvt Ltd', source: 'website', service: 'AI Automation', owner_email: '', message: 'Interested in automating invoicing', consent_status: 'opt_in' }], ['full_name', 'email', 'phone', 'company_name', 'source', 'service', 'owner_email', 'message', 'consent_status']));
  }

  // ------------------------------------------------------------------ exports
  /** Permission-controlled, scope-limited and audit-logged CSV exports. */
  @Get('exports/:entity.csv')
  @RequirePerm(P.DATA_EXPORT)
  async export(@CurrentUser() u: AuthUser, @Param('entity') entity: string, @Query() q: any, @Res() res: any) {
    let rows: any[] = [];
    let columns: string[] = [];
    const LIMIT = 50000;
    if (entity === 'leads') {
      if (!can(u, P.LEAD_READ)) throw badRequest('No access to leads');
      rows = (await this.leads.list(u, q, 1, LIMIT)).items;
      columns = ['id', 'full_name', 'email', 'phone_raw', 'company_name', 'designation', 'lifecycle_status', 'owner_name', 'source_name', 'campaign_name', 'service_name', 'priority', 'region', 'consent_status', 'next_action', 'next_action_at', 'last_activity_at', 'first_response_at', 'disqualification_reason', 'legacy_id', 'legacy_status', 'created_at'];
    } else if (entity === 'deals') {
      if (!can(u, P.DEAL_READ)) throw badRequest('No access to deals');
      rows = (await this.deals.list(u, q, 1, LIMIT)).items;
      columns = ['id', 'title', 'company_name', 'contact_name', 'service_name', 'stage_name', 'outcome', 'owner_name', 'currency', 'amount', 'probability', 'weighted_amount', 'expected_close_at', 'closed_at', 'final_value', 'loss_reason', 'win_evidence', 'next_action', 'next_action_at', 'created_at'];
    } else if (entity === 'tasks') {
      rows = (await this.activities.listTasks(u, q, 1, LIMIT)).items;
      columns = ['id', 'subject', 'task_type', 'reference_type', 'reference_label', 'owner_name', 'due_at', 'status', 'outcome', 'completed_at', 'priority', 'created_at'];
    } else throw notFound('Export');
    await this.events.audit(u, entity, null, 'export', null, { filters: q, rows: rows.length });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${entity}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(toCsv(rows, columns));
  }

  private async referenceData() {
    const toMap = (rows: any[], ...keys: string[]) => {
      const m = new Map<string, string>();
      for (const r of rows) for (const k of keys) if (r[k]) m.set(String(r[k]).toLowerCase(), r.id);
      return m;
    };
    return {
      sources: toMap(await this.db.query('SELECT id, slug, name FROM lead_sources'), 'slug', 'name'),
      services: toMap(await this.db.query('SELECT id, slug, name FROM service_categories'), 'slug', 'name'),
      campaigns: toMap(await this.db.query('SELECT id, slug, name FROM campaigns'), 'slug', 'name'),
      users: toMap(await this.db.query('SELECT id, email FROM users WHERE active AND NOT is_service'), 'email'),
    };
  }
}

function autoMap(headers: string[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const h of headers) {
    const k = h.toLowerCase().replace(/[^a-z]/g, '');
    const f = LEAD_FIELDS_FOR_IMPORT.find((x) => x.aliases.includes(k) || x.key.replace(/_/g, '') === k);
    if (f) m[h] = f.key;
  }
  return m;
}

export const _sys = systemUser;
