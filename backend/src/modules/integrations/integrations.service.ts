import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, can, loadAuthUser, requirePerm, systemUser } from '../../common/auth';
import { P } from '../../common/permissions';
import { AppError, badRequest, forbidden, notFound, parse, unauthorized, unprocessable } from '../../common/http';
import { loadScoped } from '../../common/scope';
import { decryptSecret, encryptSecret, hmacSha256, localDate, maskPii, normalizeEmail, normalizePhone, safeEqual, uuid } from '../../common/util';
import { EVENTS, EventsService } from '../../core/events.service';
import { JobsService } from '../../core/jobs.service';
import { SettingsService } from '../../core/settings.service';
import { ActivitiesService } from '../activities/activities.service';
import { AutomationService } from '../automation/automation.service';
import { LeadsService } from '../leads/leads.service';
import { advanceLeadStage } from '../sales/pipeline';
import { NotificationsService } from '../notifications/notifications.service';
import { ACCOUNTING_PROVIDERS, MESSAGE_PROVIDERS, PROVIDER_CATALOGUE, raisedhandLeads, raisedhandReplies, salesblinkContacts, salesblinkDaily } from './providers';

const connectionSchema = z.object({
  kind: z.enum(['email', 'whatsapp', 'telephony', 'accounting', 'webhook_out', 'web_form', 'calendar', 'delivery', 'outreach']),
  provider: z.string().min(2).max(40),
  name: z.string().min(2).max(120),
  status: z.enum(['active', 'disabled']).default('active'),
  config: z.record(z.any()).default({}),
  secret: z.string().max(10000).nullable().optional(),
});

/** Outbound communication channel policy (consent required before any external send). */
const CHANNEL_POLICY: Record<string, { requireOptIn: boolean }> = {
  whatsapp: { requireOptIn: true },
  sms: { requireOptIn: true },
  email: { requireOptIn: false }, // B2B follow-up allowed unless the person opted out
};

@Injectable()
export class IntegrationsService {
  private rate = new Map<string, number[]>();

  constructor(
    private db: Db,
    private events: EventsService,
    private jobs: JobsService,
    private settings: SettingsService,
    private leads: LeadsService,
    private activities: ActivitiesService,
    private notifications: NotificationsService,
    automation: AutomationService,
  ) {
    automation.subscribe((ev) => this.fanOut(ev));
    this.jobs.register('webhook.deliver', (p) => this.deliver(p.delivery_id));
    this.jobs.register('integration.call', (p) => this.callIntegration(p));
    this.jobs.register('revenue.reconcile', (p) => this.reconcile(p.connection_id));
    this.jobs.register('revenue.reconcile_all', () => this.reconcileAll());
    this.jobs.register('outreach.sync_all', () => this.syncOutreachAll());
    // System emails (password reset, invitations, digests) use the first active email connection.
    this.notifications.registerEmailSender(async (to, subject, body) => {
      const conn = await this.db.one<any>(`SELECT * FROM integration_connections WHERE kind = 'email' AND status = 'active' ORDER BY created_at LIMIT 1`);
      if (!conn) throw new Error('no email connection');
      const provider = MESSAGE_PROVIDERS.email[conn.provider];
      if (!provider) throw new Error('unknown email provider');
      await provider.send({ to, subject, body }, conn.config, this.secretOf(conn));
    });
  }

  private secretOf(conn: any): string | null {
    return conn.secret_enc ? decryptSecret(conn.secret_enc) : null;
  }
  private secretJson(conn: any): any {
    const s = this.secretOf(conn);
    if (!s) return {};
    try {
      return s.trim().startsWith('{') ? JSON.parse(s) : { secret: s };
    } catch {
      return { secret: s };
    }
  }
  private present(c: any) {
    const { secret_enc, ...rest } = c;
    return { ...rest, secret_set: !!secret_enc };
  }

  // ======================================================== connections
  catalogue() {
    return PROVIDER_CATALOGUE;
  }

  async list() {
    return (await this.db.query('SELECT * FROM integration_connections ORDER BY kind, name')).map((c) => this.present(c));
  }

  async create(user: AuthUser, body: any) {
    const b = parse(connectionSchema, body);
    if (!(PROVIDER_CATALOGUE as any)[b.kind]?.includes(b.provider)) throw badRequest(`Provider ${b.provider} is not available for ${b.kind}`);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query(
        'INSERT INTO integration_connections (id, kind, provider, name, status, config, secret_enc, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, b.kind, b.provider, b.name, b.status, b.config, b.secret ? encryptSecret(b.secret) : null, user.id],
      );
      await this.events.audit(user, 'integration_connection', id, 'created', null, { ...b, secret: b.secret ? '[set]' : null });
    });
    return this.present(await this.db.one('SELECT * FROM integration_connections WHERE id = ?', [id]));
  }

  async update(user: AuthUser, id: string, body: any) {
    const b = parse(connectionSchema.partial(), body);
    const before = await this.db.one<any>('SELECT * FROM integration_connections WHERE id = ?', [id]);
    if (!before) throw notFound('Connection');
    await this.db.tx(async () => {
      await this.db.query(
        `UPDATE integration_connections SET name = COALESCE(?, name), status = COALESCE(?, status), config = COALESCE(?::jsonb, config),
           secret_enc = CASE WHEN ? THEN ? ELSE secret_enc END, updated_at = now() WHERE id = ?`,
        [b.name, b.status, b.config ? JSON.stringify(b.config) : null, b.secret !== undefined, b.secret ? encryptSecret(b.secret) : null, id],
      );
      await this.events.audit(user, 'integration_connection', id, 'updated', this.present(before), { ...b, secret: b.secret !== undefined ? '[changed]' : undefined });
    });
    return this.present(await this.db.one('SELECT * FROM integration_connections WHERE id = ?', [id]));
  }

  async test(user: AuthUser, id: string) {
    const conn = await this.db.one<any>('SELECT * FROM integration_connections WHERE id = ?', [id]);
    if (!conn) throw notFound('Connection');
    try {
      if (conn.kind === 'outreach') {
        const r: any = await this.syncOutreach(conn.id);
        if (conn.provider === 'raisedhand') return { ok: true, message: `Connected; ${r.created} new lead(s), ${r.skipped} skipped` };
        const leads = conn.config?.import_leads === true ? `, ${r.created} new lead(s), ${r.skipped} skipped` : '';
        return { ok: true, message: `Connected; numbers updated for ${r.days} day(s)${leads}` };
      }
      if (conn.kind === 'accounting') {
        const docs = await ACCOUNTING_PROVIDERS[conn.provider].fetchDocuments(new Date(Date.now() - 86400000), conn.config, this.secretOf(conn), { wonDeals: [] });
        return { ok: true, message: `Connector reachable; ${docs.length} document(s) in the last 24h` };
      }
      if (conn.kind === 'webhook_out' || conn.kind === 'delivery') {
        if (!conn.config?.url) throw new Error('url not configured');
        const body = JSON.stringify({ type: 'ping', at: new Date().toISOString() });
        const ts = Math.floor(Date.now() / 1000).toString();
        const res = await fetch(conn.config.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CRM-Timestamp': ts, 'X-CRM-Signature': `v1=${hmacSha256(this.secretOf(conn) ?? '', `${ts}.${body}`)}` },
          body,
          signal: AbortSignal.timeout(10000),
        });
        return { ok: res.ok, message: `HTTP ${res.status}` };
      }
      if (conn.kind in MESSAGE_PROVIDERS && conn.config?.test_recipient) {
        const r = await MESSAGE_PROVIDERS[conn.kind][conn.provider].send({ to: conn.config.test_recipient, subject: 'CRM connection test', body: 'Test message from the CRM.' }, conn.config, this.secretOf(conn));
        return { ok: true, message: `Sent (${r.provider_message_id})` };
      }
      return { ok: true, message: 'Configuration saved. Set config.test_recipient to send a live test message.' };
    } catch (e: any) {
      await this.db.query(`UPDATE integration_connections SET last_error = ? WHERE id = ?`, [maskPii(e.message).slice(0, 500), id]);
      return { ok: false, message: e.message };
    }
  }

  // ======================================================== outbound webhooks (signed, outbox-driven)
  async fanOut(ev: any) {
    const conns = await this.db.query<any>(`SELECT * FROM integration_connections WHERE kind = 'webhook_out' AND status = 'active'`);
    for (const c of conns) {
      const events: string[] = c.config?.events ?? ['*'];
      if (!events.includes('*') && !events.includes(ev.event_type)) continue;
      const rows = await this.db.query<any>(
        `INSERT INTO webhook_deliveries (id, connection_id, outbox_event_id) VALUES (?, ?, ?) ON CONFLICT (connection_id, outbox_event_id) DO NOTHING RETURNING id`,
        [uuid(), c.id, ev.id],
      );
      if (rows.length) await this.jobs.enqueue('webhook.deliver', { delivery_id: rows[0].id }, { idempotencyKey: `deliver:${rows[0].id}`, maxAttempts: 8 });
    }
  }

  async deliver(deliveryId: string) {
    const d = await this.db.one<any>('SELECT * FROM webhook_deliveries WHERE id = ?', [deliveryId]);
    if (!d || d.status === 'delivered') return;
    const c = await this.db.one<any>('SELECT * FROM integration_connections WHERE id = ?', [d.connection_id]);
    const ev = await this.db.one<any>('SELECT * FROM outbox_events WHERE id = ?', [d.outbox_event_id]);
    if (!c || c.status !== 'active' || !ev) return;
    // Minimal payload: ids and event metadata only (consumers fetch details through the permissioned API).
    const body = JSON.stringify({
      id: ev.id,
      type: ev.event_type,
      version: ev.payload_version,
      entity_type: ev.entity_type,
      entity_id: ev.entity_id,
      occurred_at: ev.created_at,
      data: ev.payload,
    });
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = hmacSha256(this.secretOf(c) ?? '', `${ts}.${body}`);
    await this.db.query('UPDATE webhook_deliveries SET attempts = attempts + 1 WHERE id = ?', [deliveryId]);
    let status = 0;
    try {
      const res = await fetch(c.config.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CRM-Event': ev.event_type, 'X-CRM-Delivery': deliveryId, 'X-CRM-Timestamp': ts, 'X-CRM-Signature': `v1=${sig}` },
        body,
        signal: AbortSignal.timeout(15000),
      });
      status = res.status;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await this.db.query(`UPDATE webhook_deliveries SET status = 'delivered', response_code = ?, delivered_at = now(), last_error = NULL WHERE id = ?`, [status, deliveryId]);
    } catch (e: any) {
      await this.db.query(`UPDATE webhook_deliveries SET status = 'failed', response_code = ?, last_error = ? WHERE id = ?`, [status || null, String(e.message).slice(0, 500), deliveryId]);
      throw e; // job retry with backoff
    }
  }

  // ======================================================== inbound webhooks
  async handleInbound(provider: string, headers: Record<string, any>, rawBody: Buffer | undefined, body: any) {
    const connId = headers['x-crm-connection'];
    const conn = connId
      ? await this.db.one<any>(`SELECT * FROM integration_connections WHERE id = ? AND provider = ? AND status = 'active'`, [connId, provider])
      : await this.db.one<any>(`SELECT * FROM integration_connections WHERE provider = ? AND status = 'active' AND kind IN ('web_form','whatsapp','telephony','email') ORDER BY created_at LIMIT 1`, [provider]);
    if (!conn) throw notFound('Active connection for provider');
    const raw = rawBody ?? Buffer.from(JSON.stringify(body ?? {}));
    const secrets = this.secretJson(conn);
    let valid = false;
    if (provider === 'meta_whatsapp') {
      const sig = String(headers['x-hub-signature-256'] ?? '');
      valid = !!secrets.app_secret && safeEqual(sig, 'sha256=' + hmacSha256(secrets.app_secret, raw));
    } else {
      const ts = String(headers['x-crm-timestamp'] ?? '');
      const sig = String(headers['x-crm-signature'] ?? '');
      const fresh = /^\d+$/.test(ts) && Math.abs(Date.now() / 1000 - Number(ts)) < 300; // replay window
      const secret = secrets.secret ?? secrets.webhook_secret;
      valid = !!secret && fresh && safeEqual(sig, 'v1=' + hmacSha256(secret, `${ts}.${raw.toString('utf8')}`));
    }
    const eventIds = this.externalEventIds(provider, headers, body);
    if (!valid) {
      await this.db.query(
        `INSERT INTO webhook_events (id, connection_id, provider, external_event_id, signature_valid, status, error) VALUES (?, ?, ?, ?, FALSE, 'rejected', 'invalid signature') ON CONFLICT DO NOTHING`,
        [uuid(), conn.id, provider, `rejected:${uuid()}`],
      );
      throw unauthorized('Invalid webhook signature');
    }
    const results: any[] = [];
    for (const { id: extId, item } of eventIds) {
      const ins = await this.db.query<any>(
        `INSERT INTO webhook_events (id, connection_id, provider, external_event_id, signature_valid, payload) VALUES (?, ?, ?, ?, TRUE, ?)
         ON CONFLICT (provider, external_event_id) DO NOTHING RETURNING id`,
        [uuid(), conn.id, provider, extId, item],
      );
      if (!ins.length) {
        results.push({ id: extId, duplicate: true }); // replay protection
        continue;
      }
      try {
        const r = await this.processInbound(provider, conn, item);
        await this.db.query(`UPDATE webhook_events SET status = 'processed', payload = NULL WHERE id = ?`, [ins[0].id]);
        results.push({ id: extId, ...r });
      } catch (e: any) {
        await this.db.query(`UPDATE webhook_events SET status = 'failed', error = ? WHERE id = ?`, [String(e?.response?.message ?? e.message).slice(0, 500), ins[0].id]);
        results.push({ id: extId, error: e?.response?.message ?? e.message });
      }
    }
    return { received: results.length, results };
  }

  private externalEventIds(provider: string, headers: any, body: any): Array<{ id: string; item: any }> {
    if (provider === 'meta_whatsapp') {
      const out: Array<{ id: string; item: any }> = [];
      for (const e of body?.entry ?? [])
        for (const ch of e.changes ?? []) {
          for (const m of ch.value?.messages ?? []) out.push({ id: `msg:${m.id}`, item: { kind: 'message', message: m, contacts: ch.value?.contacts ?? [] } });
          for (const s of ch.value?.statuses ?? []) out.push({ id: `status:${s.id}:${s.status}`, item: { kind: 'status', status: s } });
        }
      return out;
    }
    const id = headers['x-crm-event-id'] ?? body?.event_id ?? body?.id;
    if (!id) throw badRequest('Missing event id (X-CRM-Event-Id header or event_id field)');
    return [{ id: String(id), item: body }];
  }

  private async processInbound(provider: string, conn: any, item: any) {
    const sys = { ...systemUser(), kind: 'integration' } as any;
    if (provider === 'web_form') {
      const lead = await this.leads.create(
        sys,
        {
          full_name: item.name ?? item.full_name,
          email: item.email ?? null,
          phone: item.phone ?? null,
          company_name: item.company ?? item.company_name ?? null,
          message: item.message ?? null,
          source_id: (await this.db.one<any>('SELECT id FROM lead_sources WHERE slug = ?', [item.source ?? conn.config?.default_source ?? 'website']))?.id ?? null,
          service_category_id: item.service ? (await this.db.one<any>('SELECT id FROM service_categories WHERE slug = ? OR lower(name) = lower(?)', [item.service, item.service]))?.id ?? null : null,
          consent_status: item.consent ? 'opt_in' : 'unknown',
          source_detail: item.page_url ?? null,
        },
        { via: 'webhook' },
      );
      return { lead_id: lead.id };
    }
    if (provider === 'meta_whatsapp') {
      if (item.kind === 'status') return { status: item.status.status };
      const m = item.message;
      const phone = normalizePhone('+' + m.from);
      // Template buttons arrive as `button`, in-chat reply buttons and lists as `interactive`.
      const choice = m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
      const text = m.text?.body ?? choice ?? `[${m.type}]`;
      let ref = await this.matchByPhone(phone);
      // A tap on "Interested" (or typing just that). "Not interested" does not match.
      const interested = /^\W*(yes\W+)?((i\s*am|i'm|im)\s+)?interested\W*$/i.test(text);
      // With this setting, a stranger becomes a lead only by showing interest; other messages are ignored.
      if (!ref && !interested && conn.config?.leads_only_interested === true) return { ignored: 'not interested' };
      if (!ref) {
        const profileName = item.contacts?.[0]?.profile?.name ?? 'WhatsApp contact';
        const lead = await this.leads.create(
          sys,
          { full_name: profileName, phone: '+' + m.from, message: text, campaign_source: 'whatsapp', source_id: (await this.db.one<any>(`SELECT id FROM lead_sources WHERE slug = 'whatsapp'`))?.id ?? null },
          { via: 'webhook' },
        );
        ref = { type: 'lead', id: lead.id };
      }
      await this.activities.insertActivity(sys, {
        activity_type: 'whatsapp', direction: 'inbound', subject: 'WhatsApp message', body: text, reference_type: ref.type, reference_id: ref.id,
        provider: 'meta_whatsapp', provider_message_id: m.id, occurred_at: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
      });
      if (ref.type === 'lead' && interested) await advanceLeadStage(this.db, ref.id, 'interested');
      if (/^\s*(stop|unsubscribe)\s*$/i.test(text)) await this.recordConsent(ref.type, ref.id, 'whatsapp', 'opt_out', 'whatsapp keyword');
      return { reference: ref };
    }
    // Generic telephony / email / messaging event: { type, direction, phone|email, agent_email, subject, body, duration_seconds, occurred_at, provider_message_id }
    const ev = parse(
      z.object({
        type: z.enum(['call', 'email', 'whatsapp', 'sms', 'meeting']),
        direction: z.enum(['inbound', 'outbound']),
        phone: z.string().optional(),
        email: z.string().optional(),
        agent_email: z.string().optional(),
        subject: z.string().max(300).optional(),
        body: z.string().max(20000).optional(),
        outcome: z.string().max(120).optional(),
        duration_seconds: z.number().int().optional(),
        occurred_at: z.coerce.date().optional(),
        provider_message_id: z.string().max(200).optional(),
      }),
      item,
    );
    const ref = (ev.phone ? await this.matchByPhone(normalizePhone(ev.phone)) : null) ?? (ev.email ? await this.matchByEmail(normalizeEmail(ev.email)) : null);
    if (!ref) return { unmatched: true };
    // Outbound activity by a known agent is attributed to that user (counts as a human response).
    let actor: AuthUser = sys;
    if (ev.agent_email && ev.direction === 'outbound') {
      const agent = await this.db.one<any>('SELECT id FROM users WHERE lower(email) = lower(?) AND active', [ev.agent_email]);
      if (agent) actor = (await loadAuthUser(this.db, agent.id)) ?? sys;
    }
    const act = await this.activities.insertActivity(actor, {
      activity_type: ev.type, direction: ev.direction, subject: ev.subject ?? `${ev.type} (${ev.direction})`, body: ev.body ?? null, outcome: ev.outcome ?? null,
      duration_seconds: ev.duration_seconds ?? null, occurred_at: ev.occurred_at, reference_type: ref.type, reference_id: ref.id,
      provider: conn.provider, provider_message_id: ev.provider_message_id ?? null,
    });
    return { reference: ref, activity_id: act?.id ?? null };
  }

  private async matchByPhone(phone: string | null) {
    if (!phone) return null;
    const lead = await this.db.one<any>(`SELECT id, converted_deal_id FROM leads WHERE phone_normalized = ? AND merged_into_id IS NULL AND archived_at IS NULL ORDER BY created_at DESC LIMIT 1`, [phone]);
    if (lead) return lead.converted_deal_id ? { type: 'deal', id: lead.converted_deal_id } : { type: 'lead', id: lead.id };
    const c = await this.db.one<any>('SELECT id FROM contacts WHERE phone_normalized = ? LIMIT 1', [phone]);
    return c ? { type: 'contact', id: c.id } : null;
  }
  private async matchByEmail(email: string | null) {
    if (!email) return null;
    const lead = await this.db.one<any>(`SELECT id, converted_deal_id FROM leads WHERE email_normalized = ? AND merged_into_id IS NULL AND archived_at IS NULL ORDER BY created_at DESC LIMIT 1`, [email]);
    if (lead) return lead.converted_deal_id ? { type: 'deal', id: lead.converted_deal_id } : { type: 'lead', id: lead.id };
    const c = await this.db.one<any>('SELECT id FROM contacts WHERE email_normalized = ? LIMIT 1', [email]);
    return c ? { type: 'contact', id: c.id } : null;
  }

  private async recordConsent(refType: string, refId: string, channel: string, status: 'opt_in' | 'opt_out', source: string) {
    await this.db.query('INSERT INTO consent_events (id, reference_type, reference_id, channel, status, source) VALUES (?, ?, ?, ?, ?, ?)', [uuid(), refType, refId, channel, status, source]);
    const table = refType === 'lead' ? 'leads' : refType === 'contact' ? 'contacts' : null;
    if (table) await this.db.query(`UPDATE ${table} SET consent_status = ? WHERE id = ?`, [status, refId]);
  }

  // ======================================================== outbound communication
  /** Send via an approved template, only with consent, rate-limited, logged on the timeline. */
  async send(user: AuthUser, body: any) {
    requirePerm(user, P.COMM_SEND);
    const b = parse(
      z.object({
        reference_type: z.enum(['lead', 'deal', 'contact']),
        reference_id: z.string().uuid(),
        channel: z.enum(['email', 'whatsapp']),
        template_id: z.string().uuid(),
        variables: z.record(z.string().max(500)).default({}),
        subject_override: z.string().max(200).optional(),
      }),
      body,
    );
    const rec = await loadScoped<any>(this.db, user, b.reference_type, b.reference_id);
    const tpl = await this.db.one<any>('SELECT * FROM message_templates WHERE id = ? AND channel = ?', [b.template_id, b.channel]);
    if (!tpl) throw notFound('Template');
    if (!tpl.approved) throw unprocessable('Template is not approved for external use');
    // Resolve the person + consent
    let person: any = rec;
    if (b.reference_type === 'deal') person = rec.primary_contact_id ? await this.db.one('SELECT * FROM contacts WHERE id = ?', [rec.primary_contact_id]) : null;
    if (!person) throw unprocessable('No contact person on this record');
    const to = b.channel === 'email' ? person.email : person.phone_normalized ?? normalizePhone(person.phone_raw);
    if (!to) throw unprocessable(`No ${b.channel === 'email' ? 'email address' : 'phone number'} on record`);
    const policy = CHANNEL_POLICY[b.channel];
    if (person.consent_status === 'opt_out') throw forbidden('This person has opted out of communications');
    if (policy.requireOptIn && person.consent_status !== 'opt_in') throw forbidden(`${b.channel} requires recorded opt-in consent`);
    const conn = await this.db.one<any>(`SELECT * FROM integration_connections WHERE kind = ? AND status = 'active' ORDER BY created_at LIMIT 1`, [b.channel]);
    if (!conn) throw badRequest(`No active ${b.channel} connection configured`);
    const limit = (await this.settings.get('communication')).rate_limit_per_minute;
    const now = Date.now();
    const hits = (this.rate.get(conn.id) ?? []).filter((t) => now - t < 60000);
    if (hits.length >= limit) throw new AppError(429, 'Rate limit reached for this channel. Try again shortly.');
    hits.push(now);
    this.rate.set(conn.id, hits);
    const owner = await this.db.one<any>('SELECT full_name FROM users WHERE id = ?', [user.id]);
    const vars = { name: person.full_name, owner: owner?.full_name ?? '', ...b.variables };
    const render = (s: string) => s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => vars[k] ?? '');
    const provider = MESSAGE_PROVIDERS[b.channel][conn.provider];
    const result = await provider.send(
      { to, subject: b.subject_override ?? (tpl.subject ? render(tpl.subject) : null), body: render(tpl.body), template_external_id: tpl.external_template_id, variables: vars },
      conn.config,
      this.secretOf(conn),
    );
    const activity = await this.db.tx(() =>
      this.activities.insertActivity(user, {
        activity_type: b.channel, direction: 'outbound', subject: tpl.subject ? render(tpl.subject) : tpl.name, body: render(tpl.body),
        reference_type: b.reference_type, reference_id: b.reference_id, provider: conn.provider, provider_message_id: result.provider_message_id, meta: { template_id: tpl.id },
      }),
    );
    return { status: result.status, provider_message_id: result.provider_message_id, activity_id: activity?.id };
  }

  // ======================================================== outreach campaign numbers
  async syncOutreachAll() {
    const conns = await this.db.query<any>(`SELECT id FROM integration_connections WHERE kind = 'outreach' AND status = 'active'`);
    for (const c of conns) {
      // One broken connection must not stop the others; the error is kept on the connection.
      await this.syncOutreach(c.id).catch(() => undefined);
    }
  }

  /** Replace the last 90 days of daily totals with what the outreach tool reports now. */
  async syncOutreach(connectionId: string) {
    const conn = await this.db.one<any>('SELECT * FROM integration_connections WHERE id = ?', [connectionId]);
    if (!conn || conn.kind !== 'outreach') throw notFound('Outreach connection');
    if (conn.provider === 'raisedhand') {
      try {
        const result = await this.importSignalLeads(this.secretOf(conn));
        await this.db.query('UPDATE integration_connections SET last_sync_at = now(), last_error = NULL WHERE id = ?', [conn.id]);
        return { days: 0, ...result };
      } catch (e: any) {
        await this.db.query('UPDATE integration_connections SET last_error = ? WHERE id = ?', [maskPii(String(e.message)).slice(0, 500), conn.id]);
        throw e;
      }
    }
    const tz = (await this.settings.workingHours()).timezone;
    const to = new Date();
    const from = new Date(to.getTime() - 90 * 86400000);
    try {
      const days = await salesblinkDaily(this.secretOf(conn), from, to, tz);
      await this.db.tx(async () => {
        // The first day of the window is partial, so it keeps the fuller figure from an earlier sync.
        const firstFullDay = localDate(new Date(from.getTime() + 86400000), tz);
        await this.db.query('DELETE FROM outreach_daily_stats WHERE connection_id = ? AND day >= ?', [conn.id, firstFullDay]);
        for (const d of days) {
          await this.db.query(
            `INSERT INTO outreach_daily_stats (connection_id, channel, day, sent, opens, clicks, replies, bounces, unsubscribes)
             VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (connection_id, day) DO NOTHING`,
            [conn.id, d.day, d.sent, d.opens, d.clicks, d.replies, d.bounces, d.unsubscribes],
          );
        }
        await this.db.query('UPDATE integration_connections SET last_sync_at = now(), last_error = NULL WHERE id = ?', [conn.id]);
      });
      // Adding people to the CRM is a separate, explicit choice on the connection.
      const imported = conn.config?.import_leads === true ? await this.importOutreachContacts(this.secretOf(conn), from) : { created: 0, skipped: 0 };
      return { days: days.length, ...imported };
    } catch (e: any) {
      await this.db.query('UPDATE integration_connections SET last_error = ? WHERE id = ?', [maskPii(String(e.message)).slice(0, 500), conn.id]);
      throw e;
    }
  }

  /**
   * Create a lead for everyone the outreach tool has emailed who is not already in the CRM, and put their
   * replies on the timeline. No assignment or SLA automations: these are cold campaign contacts.
   */
  private async importOutreachContacts(secret: string | null, from: Date) {
    const sys = { ...systemUser(), kind: 'integration' } as any;
    let created = 0;
    let skipped = 0;
    for (const person of await salesblinkContacts(secret, from)) {
      const email = normalizeEmail(person.email);
      if (!email) {
        skipped++;
        continue;
      }
      try {
        // Merged and archived leads count too, so a removed contact does not come back.
        let leadId: string | undefined = (await this.db.one<any>('SELECT id FROM leads WHERE email_normalized = ? ORDER BY (merged_into_id IS NULL) DESC, created_at DESC LIMIT 1', [email]))?.id;
        if (!leadId) {
          const fallback = person.email.split('@')[0];
          const lead = await this.leads.create(
            sys,
            {
              full_name: (person.name.length >= 2 ? person.name : fallback.length >= 2 ? fallback : person.email).slice(0, 160),
              email: person.email,
              company_name: person.company?.slice(0, 200) ?? null,
              campaign_source: 'email',
              source_detail: 'SalesBlink',
            },
            { via: 'webhook', suppressAutomation: true, skipDuplicateCheck: true },
          );
          leadId = lead.id as string;
          created++;
        }
        for (const reply of person.replies) {
          await this.activities.insertActivity(null, {
            activity_type: 'email', direction: 'inbound', subject: 'Reply to email campaign', body: reply.text, occurred_at: reply.at,
            reference_type: 'lead', reference_id: leadId!, provider: 'salesblink', provider_message_id: reply.id,
          });
        }
      } catch {
        skipped++; // one unusable address must not stop the rest
      }
    }
    return { created, skipped };
  }

  /**
   * LinkedIn leads from Raised Hand. Their lead id is kept on a timeline entry (unique per provider), so a
   * lead is created once even when it has no email or phone to match on.
   */
  private async importSignalLeads(secret: string | null) {
    const sys = { ...systemUser(), kind: 'integration' } as any;
    const known = async (externalId: string) =>
      (await this.db.one<any>(`SELECT reference_id FROM activities WHERE provider = 'raisedhand' AND provider_message_id = ?`, [externalId]))?.reference_id as string | undefined;
    let created = 0;
    let skipped = 0;
    for (const item of await raisedhandLeads(secret)) {
      try {
        let leadId = await known(item.id);
        if (!leadId) {
          const email = item.email ? normalizeEmail(item.email) : null;
          const phone = item.phone ? normalizePhone(item.phone) : null;
          await this.db.tx(async () => {
            leadId = email ? (await this.db.one<any>('SELECT id FROM leads WHERE email_normalized = ? ORDER BY created_at DESC LIMIT 1', [email]))?.id : undefined;
            const isNew = !leadId;
            if (!leadId) {
              const lead = await this.leads.create(
                sys,
                {
                  full_name: (item.name.length >= 2 ? item.name : 'LinkedIn lead').slice(0, 160),
                  email: email ? item.email : null,
                  phone: phone ? item.phone : null,
                  company_name: item.company?.slice(0, 200) ?? null,
                  designation: item.designation?.slice(0, 120) ?? null,
                  message: item.note.slice(0, 10000) || null,
                  campaign_source: 'linkedin',
                  source_detail: 'Raised Hand',
                },
                { via: 'webhook', suppressAutomation: true, skipDuplicateCheck: true, contactOptional: true },
              );
              leadId = lead.id as string;
            }
            const marker = await this.activities.insertActivity(null, {
              activity_type: 'note', direction: 'internal', subject: 'Found by Raised Hand', body: item.note || null,
              reference_type: 'lead', reference_id: leadId!, provider: 'raisedhand', provider_message_id: item.id,
            });
            if (!marker) throw new Error('already imported'); // another sync got there first: undo this copy
            if (isNew) created++;
          });
        }
        if (item.interested && leadId) await advanceLeadStage(this.db, leadId, 'interested');
      } catch {
        skipped++; // one bad record must not stop the rest
      }
    }
    for (const reply of await raisedhandReplies(secret)) {
      const leadId = await known(reply.leadId);
      if (!leadId) continue;
      await this.activities.insertActivity(null, {
        activity_type: 'note', direction: 'inbound', subject: 'LinkedIn reply', body: reply.text, occurred_at: reply.at,
        reference_type: 'lead', reference_id: leadId, provider: 'raisedhand', provider_message_id: `reply:${reply.leadId}:${reply.at.getTime()}`,
      });
    }
    return { created, skipped };
  }

  // ======================================================== accounting & delivery
  async reconcileAll() {
    const conns = await this.db.query<any>(`SELECT id FROM integration_connections WHERE kind = 'accounting' AND status = 'active' AND provider <> 'manual'`);
    for (const c of conns) await this.reconcile(c.id);
  }

  async reconcile(connectionId: string) {
    const conn = await this.db.one<any>('SELECT * FROM integration_connections WHERE id = ?', [connectionId]);
    if (!conn || conn.kind !== 'accounting') throw notFound('Accounting connection');
    const provider = ACCOUNTING_PROVIDERS[conn.provider];
    const wonDeals = await this.db.query<any>(`SELECT id, organization_id, final_value, currency, closed_at FROM deals WHERE outcome = 'won' AND final_value IS NOT NULL`);
    try {
      const docs = await provider.fetchDocuments(conn.last_sync_at ? new Date(conn.last_sync_at) : null, conn.config, this.secretOf(conn), { wonDeals });
      const verification = conn.provider === 'sandbox' ? 'unverified' : 'verified';
      let linked = 0;
      await this.db.tx(async () => {
        for (const d of docs) {
          let dealId: string | null = null;
          let orgId: string | null = null;
          if (d.deal_ref && /^[0-9a-f-]{36}$/i.test(d.deal_ref)) {
            const deal = await this.db.one<any>('SELECT id, organization_id FROM deals WHERE id = ?', [d.deal_ref]);
            if (deal) [dealId, orgId] = [deal.id, deal.organization_id];
          }
          if (!dealId && d.external_customer_id) {
            const prev = await this.db.one<any>('SELECT deal_id, organization_id FROM external_revenue_references WHERE external_system = ? AND external_customer_id = ? AND deal_id IS NOT NULL LIMIT 1', [conn.provider, d.external_customer_id]);
            if (prev) [dealId, orgId] = [prev.deal_id, prev.organization_id];
          }
          if (!dealId && d.external_invoice_id) {
            const inv = await this.db.one<any>('SELECT deal_id, organization_id FROM external_revenue_references WHERE external_system = ? AND external_record_id = ?', [conn.provider, d.external_invoice_id]);
            if (inv) [dealId, orgId] = [inv.deal_id, inv.organization_id];
          }
          if (dealId) linked++;
          await this.db.query(
            `INSERT INTO external_revenue_references (id, deal_id, organization_id, connection_id, external_system, doc_type, external_record_id, external_customer_id, external_invoice_id, amount, currency, doc_date, verification_status, last_synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, now())
             ON CONFLICT (external_system, doc_type, external_record_id) DO UPDATE SET amount = EXCLUDED.amount, currency = EXCLUDED.currency, doc_date = EXCLUDED.doc_date,
               deal_id = COALESCE(external_revenue_references.deal_id, EXCLUDED.deal_id), organization_id = COALESCE(external_revenue_references.organization_id, EXCLUDED.organization_id),
               verification_status = EXCLUDED.verification_status, last_synced_at = now()`,
            [uuid(), dealId, orgId, conn.id, conn.provider, d.doc_type, d.external_record_id, d.external_customer_id ?? null, d.external_invoice_id ?? null, d.amount, d.currency, d.doc_date, verification],
          );
        }
        await this.db.query(`UPDATE integration_connections SET last_sync_at = now(), last_error = NULL, status = 'active' WHERE id = ?`, [conn.id]);
        await this.events.emit(EVENTS.REVENUE_SYNCED, 'integration', conn.id, { connection_id: conn.id, documents: docs.length, linked }, systemUser());
      });
      return { documents: docs.length, linked_to_deals: linked, verification };
    } catch (e: any) {
      await this.db.query(`UPDATE integration_connections SET last_error = ? WHERE id = ?`, [maskPii(e.message).slice(0, 500), conn.id]);
      throw e;
    }
  }

  async callIntegration(p: { kind: string; deal_id?: string | null; rule?: string }) {
    if (p.kind !== 'delivery' || !p.deal_id) return;
    const conn = await this.db.one<any>(`SELECT * FROM integration_connections WHERE kind = 'delivery' AND status = 'active' ORDER BY created_at LIMIT 1`);
    if (!conn) {
      await this.db.query(`UPDATE handoffs SET notes = COALESCE(notes, '') || CASE WHEN notes IS NULL THEN '' ELSE E'\n' END || 'No delivery connector configured; handoff is internal only.' WHERE deal_id = ? AND status = 'pending' AND (notes IS NULL OR notes NOT LIKE '%No delivery connector%')`, [p.deal_id]);
      return;
    }
    const deal = await this.db.one<any>(
      `SELECT d.id, d.title, d.final_value, d.currency, d.closed_at, d.handover_notes, d.scope_summary, o.company_name, c.full_name AS contact_name, c.email AS contact_email, u.full_name AS owner_name
         FROM deals d LEFT JOIN organizations o ON o.id = d.organization_id LEFT JOIN contacts c ON c.id = d.primary_contact_id LEFT JOIN users u ON u.id = d.owner_id WHERE d.id = ?`,
      [p.deal_id],
    );
    const body = JSON.stringify({ type: 'deal.handoff', deal });
    const ts = Math.floor(Date.now() / 1000).toString();
    const res = await fetch(conn.config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CRM-Timestamp': ts, 'X-CRM-Signature': `v1=${hmacSha256(this.secretOf(conn) ?? '', `${ts}.${body}`)}` },
      body,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      await this.db.query(`UPDATE handoffs SET status = 'failed', updated_at = now() WHERE deal_id = ?`, [p.deal_id]);
      throw new Error(`Delivery connector HTTP ${res.status}`);
    }
    let ref: string | null = null;
    try {
      ref = ((await res.json()) as any)?.id ?? null;
    } catch {
      /* ignore */
    }
    await this.db.query(`UPDATE handoffs SET status = 'sent', external_system = ?, external_ref = ?, updated_at = now() WHERE deal_id = ?`, [conn.name, ref, p.deal_id]);
  }

  // ======================================================== manual revenue references (finance)
  async addManualReference(user: AuthUser, body: any) {
    requirePerm(user, P.REVENUE_RECONCILE);
    const b = parse(
      z.object({
        deal_id: z.string().uuid(),
        doc_type: z.enum(['quotation', 'sales_order', 'invoice', 'credit_note', 'payment']),
        external_record_id: z.string().min(1).max(120),
        external_invoice_id: z.string().max(120).nullable().optional(),
        amount: z.number().positive(),
        currency: z.string().length(3).default('INR'),
        doc_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        notes: z.string().max(1000).nullable().optional(),
      }),
      body,
    );
    const deal = await loadScoped<any>(this.db, user, 'deal', b.deal_id);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO external_revenue_references (id, deal_id, organization_id, external_system, doc_type, external_record_id, external_invoice_id, amount, currency, doc_date, verification_status, notes, created_by)
         VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
        [id, b.deal_id, deal.organization_id, b.doc_type, b.external_record_id, b.external_invoice_id ?? null, b.amount, b.currency, b.doc_date, b.notes ?? null, user.id],
      );
      await this.events.audit(user, 'external_revenue_reference', id, 'created', null, b);
    });
    return this.db.one('SELECT * FROM external_revenue_references WHERE id = ?', [id]);
  }

  async deleteManualReference(user: AuthUser, id: string) {
    requirePerm(user, P.REVENUE_RECONCILE);
    const r = await this.db.one<any>('SELECT * FROM external_revenue_references WHERE id = ?', [id]);
    if (!r) throw notFound('Reference');
    if (r.verification_status !== 'manual') throw badRequest('Only manual references can be deleted; synced records follow the accounting system');
    await this.db.tx(async () => {
      await this.db.query('DELETE FROM external_revenue_references WHERE id = ?', [id]);
      await this.events.audit(user, 'external_revenue_reference', id, 'deleted', r, null);
    });
    return { ok: true };
  }

  canManage(user: AuthUser) {
    return can(user, P.INTEGRATION_MANAGE);
  }
}
