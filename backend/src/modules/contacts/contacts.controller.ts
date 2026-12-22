import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm, can } from '../../common/auth';
import { P } from '../../common/permissions';
import { pageParams, parse, unprocessable } from '../../common/http';
import { Where, loadScoped, scopeFilter } from '../../common/scope';
import { normalizeEmail, normalizeOrg, normalizePhone, uuid } from '../../common/util';
import { EventsService, diff } from '../../core/events.service';
import { ActivitiesService } from '../activities/activities.service';

const contactInput = z.object({
  full_name: z.string().min(2).max(160),
  email: z.string().max(200).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  designation: z.string().max(120).nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  preferred_channel: z.enum(['phone', 'email', 'whatsapp', 'any']).nullable().optional(),
  consent_status: z.enum(['unknown', 'opt_in', 'opt_out']).optional(),
  owner_id: z.string().uuid().nullable().optional(),
});
const orgInput = z.object({
  company_name: z.string().min(2).max(200),
  website: z.string().max(300).nullable().optional(),
  industry: z.string().max(120).nullable().optional(),
  size_band: z.string().max(40).nullable().optional(),
  region: z.string().max(120).nullable().optional(),
  account_owner_id: z.string().uuid().nullable().optional(),
});

@ApiTags('contacts')
@Controller()
export class ContactsController {
  constructor(private db: Db, private events: EventsService, private activities: ActivitiesService) {}

  // ------------------------------------------------------------ contacts
  @Get('contacts')
  @RequirePerm(P.CONTACT_READ)
  async listContacts(@CurrentUser() u: AuthUser, @Query() q: any) {
    const { page, pageSize, offset } = pageParams(q);
    const w = new Where().add('c.archived_at IS NULL').merge(scopeFilter(u, 'contact', 'c'));
    w.addIf(q.organization_id, 'c.organization_id = ?', q.organization_id);
    if (q.q) {
      const s = `%${q.q}%`;
      w.add('c.full_name ILIKE ? OR c.email ILIKE ? OR c.phone_normalized LIKE ?', s, s, `%${String(q.q).replace(/\D/g, '') || '~'}%`);
    }
    const items = await this.db.query(
      `SELECT c.*, o.company_name, u.full_name AS owner_name FROM contacts c LEFT JOIN organizations o ON o.id = c.organization_id
         LEFT JOIN users u ON u.id = c.owner_id WHERE ${w.sql} ORDER BY c.full_name LIMIT ? OFFSET ?`,
      [...w.params, pageSize, offset],
    );
    const total = await this.db.one<any>(`SELECT count(*)::int AS c FROM contacts c WHERE ${w.sql}`, w.params);
    return { items, page, page_size: pageSize, total: total.c };
  }

  @Get('contacts/:id')
  @RequirePerm(P.CONTACT_READ)
  async getContact(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const c = await loadScoped<any>(this.db, u, 'contact', id);
    const [org, deals, leads, consent] = await Promise.all([
      c.organization_id ? this.db.one('SELECT * FROM organizations WHERE id = ?', [c.organization_id]) : null,
      this.db.query(
        `SELECT d.id, d.title, d.outcome, d.amount, ds.name AS stage_name FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id
          WHERE d.primary_contact_id = ? OR d.id IN (SELECT deal_id FROM deal_stakeholders WHERE contact_id = ?)`,
        [id, id],
      ),
      this.db.query('SELECT id, full_name, lifecycle_status, created_at FROM leads WHERE contact_id = ?', [id]),
      this.db.query(`SELECT * FROM consent_events WHERE reference_type = 'contact' AND reference_id = ? ORDER BY occurred_at DESC`, [id]),
    ]);
    return { ...c, organization: org, deals: can(u, P.DEAL_FINANCIALS) ? deals : deals.map((d: any) => ({ ...d, amount: null })), leads, consent_history: consent };
  }

  @Post('contacts')
  @RequirePerm(P.CONTACT_WRITE)
  async createContact(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(contactInput, body);
    const email = b.email ? normalizeEmail(b.email) : null;
    if (b.email && !email) throw unprocessable('Validation failed', [{ field: 'email', message: 'Invalid email' }]);
    const phone = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phone) throw unprocessable('Validation failed', [{ field: 'phone', message: 'Invalid phone' }]);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO contacts (id, full_name, email, email_normalized, phone_raw, phone_normalized, designation, organization_id, preferred_channel, consent_status, owner_id, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, b.full_name, b.email ?? null, email, b.phone ?? null, phone, b.designation ?? null, b.organization_id ?? null, b.preferred_channel ?? null, b.consent_status ?? 'unknown', b.owner_id ?? u.id, u.id, u.id],
      );
      await this.events.audit(u, 'contact', id, 'created', null, b);
    });
    return this.db.one('SELECT * FROM contacts WHERE id = ?', [id]);
  }

  @Patch('contacts/:id')
  @RequirePerm(P.CONTACT_WRITE)
  async updateContact(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(contactInput.partial(), body);
    const before = await loadScoped<any>(this.db, u, 'contact', id);
    const patch: any = { ...b };
    if ('email' in b) {
      patch.email_normalized = b.email ? normalizeEmail(b.email) : null;
      if (b.email && !patch.email_normalized) throw unprocessable('Validation failed', [{ field: 'email', message: 'Invalid email' }]);
    }
    if ('phone' in b) {
      patch.phone_raw = b.phone;
      patch.phone_normalized = b.phone ? normalizePhone(b.phone) : null;
      delete patch.phone;
    }
    const d = diff(before, patch);
    if (!d.changed.length) return before;
    await this.db.tx(async () => {
      await this.db.query(`UPDATE contacts SET ${d.changed.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = now() WHERE id = ?`, [
        ...d.changed.map((k) => patch[k]),
        u.id,
        id,
      ]);
      if ('consent_status' in d.after) {
        await this.db.query(`INSERT INTO consent_events (id, reference_type, reference_id, channel, status, source, actor_id) VALUES (?, 'contact', ?, 'all', ?, 'ui', ?)`, [
          uuid(), id, patch.consent_status === 'opt_in' ? 'opt_in' : 'opt_out', u.id,
        ]);
      }
      await this.events.audit(u, 'contact', id, 'updated', d.before, d.after);
    });
    return this.db.one('SELECT * FROM contacts WHERE id = ?', [id]);
  }

  @Get('contacts/:id/timeline')
  @RequirePerm(P.CONTACT_READ)
  contactTimeline(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.activities.timeline(u, 'contact', id);
  }

  // ------------------------------------------------------------ organisations
  @Get('organizations')
  @RequirePerm(P.CONTACT_READ)
  async listOrgs(@CurrentUser() u: AuthUser, @Query() q: any) {
    const { page, pageSize, offset } = pageParams(q);
    const w = new Where().add('o.archived_at IS NULL').merge(scopeFilter(u, 'organization', 'o'));
    w.addIf(q.q, 'o.company_name ILIKE ?', `%${q.q}%`);
    w.addIf(q.is_customer === '1', 'o.is_customer');
    const items = await this.db.query(
      `SELECT o.*, u.full_name AS owner_name,
         (SELECT count(*)::int FROM deals d WHERE d.organization_id = o.id AND d.outcome = 'open') AS open_deals,
         (SELECT count(*)::int FROM contacts c WHERE c.organization_id = o.id) AS contacts
       FROM organizations o LEFT JOIN users u ON u.id = o.account_owner_id WHERE ${w.sql} ORDER BY o.company_name LIMIT ? OFFSET ?`,
      [...w.params, pageSize, offset],
    );
    const total = await this.db.one<any>(`SELECT count(*)::int AS c FROM organizations o WHERE ${w.sql}`, w.params);
    return { items, page, page_size: pageSize, total: total.c };
  }

  @Get('organizations/:id')
  @RequirePerm(P.CONTACT_READ)
  async getOrg(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const o = await loadScoped<any>(this.db, u, 'organization', id);
    const dealScope = scopeFilter(u, 'deal', 'd');
    const [contacts, deals, leads, revenue] = await Promise.all([
      this.db.query('SELECT * FROM contacts WHERE organization_id = ? AND archived_at IS NULL ORDER BY full_name', [id]),
      this.db.query(
        `SELECT d.id, d.title, d.outcome, d.amount, d.currency, d.expected_close_at, ds.name AS stage_name, u.full_name AS owner_name
           FROM deals d JOIN deal_stages ds ON ds.id = d.stage_id LEFT JOIN users u ON u.id = d.owner_id
          WHERE d.organization_id = ? AND (${dealScope.sql}) ORDER BY d.created_at DESC`,
        [id, ...dealScope.params],
      ),
      this.db.query('SELECT id, full_name, lifecycle_status, created_at FROM leads WHERE organization_id = ? AND merged_into_id IS NULL', [id]),
      can(u, P.REVENUE_READ) ? this.db.query('SELECT * FROM external_revenue_references WHERE organization_id = ? ORDER BY doc_date DESC', [id]) : [],
    ]);
    return { ...o, contacts, deals: can(u, P.DEAL_FINANCIALS) ? deals : deals.map((d: any) => ({ ...d, amount: null })), leads, external_revenue_references: revenue };
  }

  @Post('organizations')
  @RequirePerm(P.CONTACT_WRITE)
  async createOrg(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(orgInput, body);
    const dup = await this.db.one<any>('SELECT id, company_name FROM organizations WHERE name_normalized = ? AND archived_at IS NULL', [normalizeOrg(b.company_name)]);
    if (dup && !body.confirm_not_duplicate) {
      throw unprocessable('An organisation with a similar name exists', [{ field: 'company_name', message: `Possible duplicate: ${dup.company_name}`, id: dup.id }]);
    }
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO organizations (id, company_name, name_normalized, website, industry, size_band, region, account_owner_id, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, b.company_name, normalizeOrg(b.company_name), b.website ?? null, b.industry ?? null, b.size_band ?? null, b.region ?? null, b.account_owner_id ?? u.id, u.id, u.id],
      );
      await this.events.audit(u, 'organization', id, 'created', null, b);
    });
    return this.db.one('SELECT * FROM organizations WHERE id = ?', [id]);
  }

  @Patch('organizations/:id')
  @RequirePerm(P.CONTACT_WRITE)
  async updateOrg(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(orgInput.partial(), body);
    const before = await loadScoped<any>(this.db, u, 'organization', id);
    const patch: any = { ...b };
    if (b.company_name) patch.name_normalized = normalizeOrg(b.company_name);
    const d = diff(before, patch);
    if (!d.changed.length) return before;
    await this.db.tx(async () => {
      await this.db.query(`UPDATE organizations SET ${d.changed.map((k) => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = now() WHERE id = ?`, [
        ...d.changed.map((k) => patch[k]),
        u.id,
        id,
      ]);
      await this.events.audit(u, 'organization', id, 'updated', d.before, d.after);
    });
    return this.db.one('SELECT * FROM organizations WHERE id = ?', [id]);
  }

  @Get('organizations/:id/timeline')
  @RequirePerm(P.CONTACT_READ)
  orgTimeline(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.activities.timeline(u, 'organization', id);
  }
}

@ApiTags('tasks')
@Controller()
export class TasksController {
  constructor(private activities: ActivitiesService) {}

  @Get('tasks')
  @RequirePerm(P.TASK_READ)
  list(@CurrentUser() u: AuthUser, @Query() q: any) {
    const { page, pageSize } = pageParams(q);
    return this.activities.listTasks(u, q, page, pageSize);
  }

  @Post('tasks')
  @RequirePerm(P.TASK_WRITE)
  async create(@CurrentUser() u: AuthUser, @Body() body: any) {
    const { taskInput } = await import('../activities/activities.service');
    return (await this.activities.createTask(u, parse(taskInput, body))).task;
  }

  @Patch('tasks/:id')
  @RequirePerm(P.TASK_WRITE)
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.activities.updateTask(u, id, body);
  }

  @Post('tasks/:id/complete')
  @HttpCode(200)
  @RequirePerm(P.TASK_WRITE)
  complete(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.activities.completeTask(u, id, body);
  }

  @Post('activities')
  @RequirePerm(P.TASK_WRITE)
  log(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.activities.logActivity(u, body);
  }
}
