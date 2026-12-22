import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, Public, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { forbidden, notFound } from '../../common/http';
import { hmacSha256, safeEqual } from '../../common/util';
import { config } from '../../config';
import { JobsService } from '../../core/jobs.service';
import { IntegrationsService } from './integrations.service';

@ApiTags('integrations')
@Controller()
export class IntegrationsController {
  constructor(private svc: IntegrationsService, private db: Db, private jobs: JobsService) {}

  @Get('integrations/catalogue')
  @RequirePerm(P.INTEGRATION_MANAGE)
  catalogue() {
    return this.svc.catalogue();
  }

  @Get('integrations')
  @RequirePerm(P.INTEGRATION_MANAGE)
  list() {
    return this.svc.list();
  }

  @Post('integrations')
  @RequirePerm(P.INTEGRATION_MANAGE)
  create(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.svc.create(u, body);
  }

  @Patch('integrations/:id')
  @RequirePerm(P.INTEGRATION_MANAGE)
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.svc.update(u, id, body);
  }

  @Post('integrations/:id/test')
  @HttpCode(200)
  @RequirePerm(P.INTEGRATION_MANAGE)
  test(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.test(u, id);
  }

  @Get('integrations/:id/deliveries')
  @RequirePerm(P.INTEGRATION_MANAGE)
  deliveries(@Param('id') id: string) {
    return this.db.query('SELECT * FROM webhook_deliveries WHERE connection_id = ? ORDER BY created_at DESC LIMIT 200', [id]);
  }

  @Get('integrations/:id/inbound-events')
  @RequirePerm(P.INTEGRATION_MANAGE)
  inbound(@Param('id') id: string) {
    return this.db.query('SELECT id, provider, external_event_id, signature_valid, status, error, received_at FROM webhook_events WHERE connection_id = ? ORDER BY received_at DESC LIMIT 200', [id]);
  }

  /** Queue external accounting revenue reconciliation (admin / finance). */
  @Post('integrations/:id/reconcile-revenue')
  @HttpCode(202)
  async reconcile(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    if (!u.permissions.has(P.REVENUE_RECONCILE) && !u.permissions.has(P.INTEGRATION_MANAGE)) throw forbidden();
    const conn = await this.db.one<any>(`SELECT id FROM integration_connections WHERE id = ? AND kind = 'accounting'`, [id]);
    if (!conn) throw notFound('Accounting connection');
    const jobId = await this.jobs.enqueue('revenue.reconcile', { connection_id: id }, { idempotencyKey: `reconcile:${id}:${new Date().toISOString().slice(0, 16)}` });
    return { queued: true, job_id: jobId };
  }

  @Get('revenue/connections')
  @RequirePerm(P.REVENUE_READ)
  accountingConnections() {
    return this.db.query(`SELECT id, name, provider, status, last_sync_at, last_error FROM integration_connections WHERE kind = 'accounting' ORDER BY name`);
  }

  @Post('revenue/references')
  @RequirePerm(P.REVENUE_RECONCILE)
  addReference(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.svc.addManualReference(u, body);
  }

  @Delete('revenue/references/:id')
  @RequirePerm(P.REVENUE_RECONCILE)
  deleteReference(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.deleteManualReference(u, id);
  }

  @Post('communications/send')
  @HttpCode(200)
  @RequirePerm(P.COMM_SEND)
  send(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.svc.send(u, body);
  }

  /** Personal calendar feed (ICS) of the signed-in user's open meetings and tasks. */
  @Get('calendar/feed-url')
  calendarUrl(@CurrentUser() u: AuthUser) {
    const sig = hmacSha256(config.appSecret, `cal:${u.id}`);
    return { url: `${config.publicApiUrl}/api/v1/calendar/feed.ics?u=${u.id}&sig=${sig}` };
  }

  @Public()
  @Get('calendar/feed.ics')
  async calendarFeed(@Query('u') userId: string, @Query('sig') sig: string, @Res() res: any) {
    if (!userId || !sig || !safeEqual(sig, hmacSha256(config.appSecret, `cal:${userId}`))) throw forbidden();
    const tasks = await this.db.query<any>(
      `SELECT id, subject, task_type, due_at, description FROM tasks WHERE owner_id = ? AND status = 'open' AND due_at IS NOT NULL AND due_at > now() - interval '30 days' ORDER BY due_at LIMIT 500`,
      [userId],
    );
    const fmt = (d: Date) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const esc = (s: string) => String(s ?? '').replace(/[\\;,]/g, (m) => '\\' + m).replace(/\n/g, '\\n');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//AI Automation Labs//CRM//EN', 'X-WR-CALNAME:CRM tasks'];
    for (const t of tasks) {
      const start = new Date(t.due_at);
      const end = new Date(start.getTime() + (t.task_type === 'meeting' ? 60 : 15) * 60000);
      lines.push('BEGIN:VEVENT', `UID:${t.id}@crm`, `DTSTAMP:${fmt(new Date())}`, `DTSTART:${fmt(start)}`, `DTEND:${fmt(end)}`, `SUMMARY:${esc(t.subject)}`, `DESCRIPTION:${esc(t.description ?? '')}`, 'END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.send(lines.join('\r\n'));
  }
}

/** Inbound provider webhooks: signature-verified, replay-protected, payload-validated. */
@ApiTags('webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private svc: IntegrationsService, private db: Db) {}

  /** Meta (WhatsApp Cloud API) subscription verification handshake. */
  @Public()
  @Get(':provider')
  async verify(@Param('provider') provider: string, @Query() q: any, @Res() res: any) {
    if (provider !== 'meta_whatsapp' || q['hub.mode'] !== 'subscribe') throw notFound();
    const conns = await this.db.query<any>(`SELECT config FROM integration_connections WHERE provider = 'meta_whatsapp' AND status = 'active'`);
    if (!conns.some((c) => c.config?.verify_token && c.config.verify_token === q['hub.verify_token'])) throw forbidden();
    res.status(200).send(String(q['hub.challenge'] ?? ''));
  }

  @Public()
  @Post(':provider')
  @HttpCode(200)
  receive(@Param('provider') provider: string, @Req() req: any, @Body() body: any) {
    return this.svc.handleInbound(provider, req.headers, req.rawBody, body);
  }
}
