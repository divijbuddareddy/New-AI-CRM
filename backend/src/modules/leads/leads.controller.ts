import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { pageParams, parse } from '../../common/http';
import { normalizeEmail, normalizePhone, uuid } from '../../common/util';
import { ActivitiesService } from '../activities/activities.service';
import { LeadsService } from './leads.service';
import { CAMPAIGN_SOURCES, advanceLeadStage } from '../sales/pipeline';

@ApiTags('leads')
@Controller('leads')
export class LeadsController {
  constructor(private leads: LeadsService, private activities: ActivitiesService, private db: Db) {}

  @Get()
  @RequirePerm(P.LEAD_READ)
  list(@CurrentUser() u: AuthUser, @Query() q: any) {
    const { page, pageSize } = pageParams(q);
    return this.leads.list(u, q, page, pageSize);
  }

  @Get('duplicates')
  @RequirePerm(P.LEAD_READ)
  duplicates(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.leads.findDuplicates(u, q, q.exclude_id);
  }

  @Post()
  @RequirePerm(P.LEAD_CREATE)
  create(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.leads.create(u, body, { via: 'ui' });
  }

  @Post('bulk')
  @HttpCode(200)
  @RequirePerm(P.LEAD_BULK)
  bulk(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.leads.bulk(u, body);
  }

  @Get(':id')
  @RequirePerm(P.LEAD_READ)
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.leads.get(u, id);
  }

  @Patch(':id')
  @RequirePerm(P.LEAD_UPDATE)
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.leads.update(u, id, body);
  }

  @Get(':id/timeline')
  @RequirePerm(P.LEAD_READ)
  timeline(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.activities.timeline(u, 'lead', id);
  }

  @Post(':id/assign')
  @HttpCode(200)
  @RequirePerm(P.LEAD_ASSIGN)
  assign(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(z.object({ owner_id: z.string().uuid().nullable(), reason: z.string().max(300).nullable().optional() }), body);
    return this.leads.assign(u, id, b.owner_id, b.reason ?? null);
  }

  @Post(':id/auto-assign')
  @HttpCode(200)
  @RequirePerm(P.LEAD_ASSIGN)
  async autoAssign(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const owner = await this.leads.pickOwner();
    if (!owner) return { assigned: false, message: 'No eligible users in the assignment rule (or mode is manual)' };
    return { assigned: true, lead: await this.leads.assign(u, id, owner, 'Assignment rule (manual trigger)') };
  }

  @Post(':id/status')
  @HttpCode(200)
  @RequirePerm(P.LEAD_UPDATE)
  status(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.leads.changeStatus(u, id, body);
  }

  @Post(':id/convert')
  @HttpCode(200)
  @RequirePerm(P.LEAD_CONVERT)
  convert(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.leads.convert(u, id, body);
  }

  @Post(':id/merge')
  @HttpCode(200)
  @RequirePerm(P.LEAD_MERGE)
  merge(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.leads.merge(u, id, body);
  }

  @Post(':id/not-duplicate')
  @HttpCode(200)
  @RequirePerm(P.LEAD_MERGE)
  notDuplicate(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.leads.markNotDuplicate(u, id);
  }

  @Post(':id/share')
  @HttpCode(200)
  @RequirePerm(P.RECORD_SHARE)
  share(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.leads.share(u, id, body);
  }

  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.leads.archive(u, id, body?.reason);
  }
}

/** Authenticated web/API lead intake (API key with lead.intake scope). */
@ApiTags('intake')
@Controller('intake')
export class IntakeController {
  constructor(private leads: LeadsService, private db: Db) {}

  /**
   * Automatic feed for one campaign channel. Point the campaign tool (or Zapier/Make/n8n) here with an
   * API key. Sending the same person again updates their lead instead of creating another.
   */
  @Post('campaigns/:channel')
  @RequirePerm(P.LEAD_INTAKE)
  async campaign(@CurrentUser() u: AuthUser, @Param('channel') channel: string, @Body() body: any) {
    const source = parse(z.object({ channel: z.enum(CAMPAIGN_SOURCES) }), { channel }).channel;
    const b = parse(
      z.object({
        full_name: z.string().min(2).max(160),
        email: z.string().max(200).nullable().optional(),
        phone: z.string().max(40).nullable().optional(),
        company_name: z.string().max(200).nullable().optional(),
        message: z.string().max(10000).nullable().optional(),
        interested: z.boolean().optional(),
        consent: z.boolean().optional(),
      }),
      body,
    );
    const email = b.email ? normalizeEmail(b.email) : null;
    const phone = b.phone ? normalizePhone(b.phone) : null;
    const existing = await this.db.one<any>(
      `SELECT id FROM leads WHERE campaign_source = ? AND merged_into_id IS NULL AND archived_at IS NULL
          AND (email_normalized = ? OR phone_normalized = ?) ORDER BY created_at DESC LIMIT 1`,
      [source, email, phone],
    );
    const id: string =
      existing?.id ??
      (
        await this.leads.create(
          u,
          {
            full_name: b.full_name, email: b.email, phone: b.phone, company_name: b.company_name, message: b.message,
            campaign_source: source, consent_status: b.consent ? 'opt_in' : 'unknown',
          },
          { via: 'intake' },
        )
      ).id;
    if (b.interested) await advanceLeadStage(this.db, id, 'interested');
    return { id, created: !existing };
  }

  @Post('leads')
  @RequirePerm(P.LEAD_INTAKE)
  async intake(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(
      z.object({
        full_name: z.string().min(2).max(160),
        email: z.string().max(200).nullable().optional(),
        phone: z.string().max(40).nullable().optional(),
        company_name: z.string().max(200).nullable().optional(),
        message: z.string().max(10000).nullable().optional(),
        source: z.string().max(60).optional(),
        campaign: z.string().max(120).optional(),
        campaign_source: z.enum(['email', 'whatsapp', 'linkedin']).optional(),
        service: z.string().max(120).optional(),
        source_detail: z.string().max(300).optional(),
        consent: z.boolean().optional(),
        utm: z.record(z.string()).optional(),
      }),
      body,
    );
    const source = b.source ? await this.db.one<any>('SELECT id FROM lead_sources WHERE slug = ? OR lower(name) = lower(?)', [b.source, b.source]) : null;
    const service = b.service ? await this.db.one<any>('SELECT id FROM service_categories WHERE slug = ? OR lower(name) = lower(?)', [b.service, b.service]) : null;
    const campaign = b.campaign ? await this.db.one<any>('SELECT id FROM campaigns WHERE slug = ? OR lower(name) = lower(?)', [b.campaign, b.campaign]) : null;
    const lead = await this.leads.create(
      u,
      {
        full_name: b.full_name,
        email: b.email,
        phone: b.phone,
        company_name: b.company_name,
        message: b.message,
        source_id: source?.id ?? null,
        service_category_id: service?.id ?? null,
        campaign_id: campaign?.id ?? null,
        campaign_source: b.campaign_source ?? null,
        source_detail: [b.source_detail, b.utm ? JSON.stringify(b.utm) : null].filter(Boolean).join(' ') || null,
        consent_status: b.consent ? 'opt_in' : 'unknown',
      },
      { via: 'intake' },
    );
    return { id: lead.id, possible_duplicate: !!lead.possible_duplicate_of };
  }
}

@ApiTags('saved-views')
@Controller('saved-views')
export class SavedViewsController {
  constructor(private db: Db) {}

  @Get()
  list(@CurrentUser() u: AuthUser, @Query('entity') entity: string) {
    return this.db.query('SELECT * FROM saved_views WHERE entity = ? AND (user_id = ? OR is_shared) ORDER BY name', [entity ?? 'lead', u.id]);
  }

  @Post()
  async create(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(
      z.object({ entity: z.enum(['lead', 'deal', 'task']), name: z.string().min(1).max(80), filters: z.record(z.any()), columns: z.array(z.string()).default([]), is_shared: z.boolean().default(false) }),
      body,
    );
    const id = uuid();
    await this.db.query('INSERT INTO saved_views (id, user_id, entity, name, filters, columns, is_shared) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      id, u.id, b.entity, b.name, b.filters, JSON.stringify(b.columns), b.is_shared,
    ]);
    return this.db.one('SELECT * FROM saved_views WHERE id = ?', [id]);
  }

  @Delete(':id')
  async remove(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query('DELETE FROM saved_views WHERE id = ? AND user_id = ?', [id, u.id]);
    return { ok: true };
  }
}
