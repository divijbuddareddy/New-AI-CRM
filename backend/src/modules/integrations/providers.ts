/**
 * Provider adapters. Each adapter isolates vendor-specific payloads and credentials so a vendor can be
 * replaced without touching CRM business logic. Secrets are passed in decrypted only at call time.
 */
import { hmacSha256, randomToken } from '../../common/util';

export interface SendResult {
  provider_message_id: string;
  status: 'sent' | 'queued';
  raw?: any;
}

export interface MessageProvider {
  send(input: { to: string; subject?: string | null; body: string; template_external_id?: string | null; variables?: Record<string, string> }, config: any, secret: string | null): Promise<SendResult>;
}

export interface AccountingDoc {
  doc_type: 'quotation' | 'sales_order' | 'invoice' | 'credit_note' | 'payment';
  external_record_id: string;
  external_customer_id?: string | null;
  external_invoice_id?: string | null;
  amount: number;
  currency: string;
  doc_date: string; // YYYY-MM-DD
  deal_ref?: string | null; // CRM deal id if the accounting system stores it
  customer_name?: string | null;
}

export interface AccountingProvider {
  fetchDocuments(since: Date | null, config: any, secret: string | null, ctx: { wonDeals: any[] }): Promise<AccountingDoc[]>;
}

async function postJson(url: string, body: any, headers: Record<string, string>, timeoutMs = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctl.signal });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON */
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    return { status: res.status, json, text };
  } finally {
    clearTimeout(t);
  }
}

/** Development / test adapter: records the message and logs it; nothing leaves the server. */
export const consoleProvider: MessageProvider = {
  async send(input) {
    const id = 'console_' + randomToken(8);
    console.log(`[provider:console] message ${id} to=${input.to.replace(/.(?=.{3})/g, '*')} subject=${input.subject ?? ''}`);
    return { provider_message_id: id, status: 'sent' };
  },
};

/** Generic signed HTTP webhook (works with Zapier/Make/n8n or an in-house relay). */
export const httpWebhookProvider: MessageProvider = {
  async send(input, config, secret) {
    if (!config?.url) throw new Error('Webhook URL not configured');
    const body = { type: 'message.send', ...input, sent_at: new Date().toISOString() };
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = secret ? hmacSha256(secret, `${ts}.${JSON.stringify(body)}`) : '';
    const r = await postJson(config.url, body, { 'X-CRM-Timestamp': ts, 'X-CRM-Signature': `v1=${sig}` });
    return { provider_message_id: r.json?.id ?? 'webhook_' + randomToken(8), status: 'queued', raw: r.json };
  },
};

/** SendGrid v3 Mail Send API. config: { from_email, from_name } secret: API key */
export const sendgridProvider: MessageProvider = {
  async send(input, config, secret) {
    if (!secret) throw new Error('SendGrid API key not configured');
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: input.to }] }],
          from: { email: config.from_email, name: config.from_name ?? undefined },
          subject: input.subject ?? '(no subject)',
          content: [{ type: 'text/plain', value: input.body }],
        }),
        signal: ctl.signal,
      });
      if (res.status >= 300) throw new Error(`SendGrid HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return { provider_message_id: res.headers.get('x-message-id') ?? 'sg_' + randomToken(8), status: 'queued' };
    } finally {
      clearTimeout(t);
    }
  },
};

/** Resend email API. config: { from_email, from_name } secret: API key */
export const resendProvider: MessageProvider = {
  async send(input, config, secret) {
    if (!secret) throw new Error('Resend API key not configured');
    if (!config?.from_email) throw new Error('from_email not configured');
    const r = await postJson(
      'https://api.resend.com/emails',
      { from: config.from_name ? `${config.from_name} <${config.from_email}>` : config.from_email, to: [input.to], subject: input.subject ?? '(no subject)', text: input.body },
      { Authorization: `Bearer ${secret}` },
    );
    return { provider_message_id: r.json?.id ?? 'resend_' + randomToken(8), status: 'queued' };
  },
};

/**
 * WhatsApp Business Cloud API (Meta). config: { phone_number_id, api_version, language, verify_token }.
 * secret: the access token, or JSON {"access_token":"...","app_secret":"..."} (app_secret verifies inbound webhooks). Templates only.
 */
export const metaWhatsappProvider: MessageProvider = {
  async send(input, config, rawSecret) {
    let secret = rawSecret;
    if (rawSecret?.trim().startsWith('{')) {
      try {
        secret = JSON.parse(rawSecret).access_token ?? null;
      } catch {
        secret = null;
      }
    }
    if (!secret || !config?.phone_number_id) throw new Error('WhatsApp Cloud API not configured');
    if (!input.template_external_id) throw new Error('WhatsApp outbound messages require an approved template (external_template_id)');
    const version = config.api_version ?? 'v21.0';
    const params = Object.values(input.variables ?? {}).map((v) => ({ type: 'text', text: v }));
    const r = await postJson(
      `https://graph.facebook.com/${version}/${config.phone_number_id}/messages`,
      {
        messaging_product: 'whatsapp',
        to: input.to.replace(/^\+/, ''),
        type: 'template',
        template: { name: input.template_external_id, language: { code: config.language ?? 'en' }, components: params.length ? [{ type: 'body', parameters: params }] : [] },
      },
      { Authorization: `Bearer ${secret}` },
    );
    return { provider_message_id: r.json?.messages?.[0]?.id ?? 'wa_' + randomToken(8), status: 'sent', raw: r.json };
  },
};

export const MESSAGE_PROVIDERS: Record<string, Record<string, MessageProvider>> = {
  email: { console: consoleProvider, http_webhook: httpWebhookProvider, sendgrid: sendgridProvider, resend: resendProvider },
  whatsapp: { console: consoleProvider, http_webhook: httpWebhookProvider, meta_whatsapp: metaWhatsappProvider },
  telephony: { console: consoleProvider, http_webhook: httpWebhookProvider },
};

/** Manual entries only: no sync (finance records references by hand; shown as unverified/manual). */
export const manualAccounting: AccountingProvider = {
  async fetchDocuments() {
    return [];
  },
};

/**
 * Generic REST connector (provider-neutral). Expects GET {base_url}{documents_path}?since=ISO returning
 * [{ doc_type, id, customer_id, invoice_id, amount, currency, date, deal_ref, customer_name }].
 * A thin mapping service can expose any accounting system (Zoho Books, Tally, QuickBooks, ERPNext...) in this shape.
 */
export const genericRestAccounting: AccountingProvider = {
  async fetchDocuments(since, config, secret) {
    if (!config?.base_url) throw new Error('base_url not configured');
    const url = new URL((config.documents_path ?? '/documents').replace(/^\/?/, '/'), config.base_url);
    if (since) url.searchParams.set('since', since.toISOString());
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 30000);
    try {
      const res = await fetch(url, { headers: secret ? { Authorization: `Bearer ${secret}` } : {}, signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: any = await res.json();
      const list: any[] = Array.isArray(data) ? data : data.documents ?? data.data ?? [];
      return list.map((d) => ({
        doc_type: d.doc_type,
        external_record_id: String(d.id),
        external_customer_id: d.customer_id ?? null,
        external_invoice_id: d.invoice_id ?? null,
        amount: Number(d.amount),
        currency: d.currency ?? 'INR',
        doc_date: String(d.date).slice(0, 10),
        deal_ref: d.deal_ref ?? null,
        customer_name: d.customer_name ?? null,
      }));
    } finally {
      clearTimeout(t);
    }
  },
};

/** Sandbox connector for UAT: generates invoice/payment documents for won deals. Labelled "sandbox" in every record. */
export const sandboxAccounting: AccountingProvider = {
  async fetchDocuments(_since, _config, _secret, ctx) {
    const docs: AccountingDoc[] = [];
    for (const d of ctx.wonDeals) {
      const date = new Date(d.closed_at).toISOString().slice(0, 10);
      docs.push({ doc_type: 'invoice', external_record_id: `SBX-INV-${d.id.slice(0, 8)}`, amount: Number(d.final_value), currency: d.currency, doc_date: date, deal_ref: d.id, external_customer_id: `SBX-CUST-${(d.organization_id ?? d.id).slice(0, 8)}` });
      docs.push({ doc_type: 'payment', external_record_id: `SBX-PAY-${d.id.slice(0, 8)}`, external_invoice_id: `SBX-INV-${d.id.slice(0, 8)}`, amount: Math.round(Number(d.final_value) * 0.5), currency: d.currency, doc_date: date, deal_ref: d.id });
    }
    return docs;
  },
};

export const ACCOUNTING_PROVIDERS: Record<string, AccountingProvider> = {
  manual: manualAccounting,
  generic_rest: genericRestAccounting,
  sandbox: sandboxAccounting,
};

export const PROVIDER_CATALOGUE = {
  email: ['console', 'http_webhook', 'sendgrid', 'resend'],
  whatsapp: ['console', 'http_webhook', 'meta_whatsapp'],
  telephony: ['console', 'http_webhook'],
  accounting: Object.keys(ACCOUNTING_PROVIDERS),
  webhook_out: ['signed_webhook'],
  web_form: ['web_form'],
  delivery: ['http_webhook'],
  calendar: ['ics_feed'],
  outreach: ['salesblink', 'raisedhand'],
};

export interface OutreachDay {
  day: string; // YYYY-MM-DD
  sent: number;
  opens: number;
  clicks: number;
  replies: number;
  bounces: number;
  unsubscribes: number;
}

/** SalesBlink public API, daily email campaign totals. secret: the API key. */
export async function salesblinkDaily(secret: string | null, from: Date, to: Date, timezone: string): Promise<OutreachDay[]> {
  if (!secret) throw new Error('SalesBlink API key not configured');
  const url = new URL('https://run.salesblink.io/api/public/v1.0.0/analytics/daily');
  url.searchParams.set('from', String(from.getTime()));
  url.searchParams.set('to', String(to.getTime()));
  url.searchParams.set('timezone', timezone);
  const res = await fetch(url, { headers: { Authorization: secret }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`SalesBlink HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json: any = await res.json();
  if (json?.success === false || !Array.isArray(json?.data)) throw new Error(`SalesBlink: ${json?.message ?? 'unexpected response'}`);
  const n = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
  return json.data.map((d: any) => ({
    day: String(d.date).slice(0, 10),
    sent: n(d.sent),
    opens: n(d.opens),
    clicks: n(d.clicks),
    replies: n(d.replies),
    bounces: n(d.bounces),
    unsubscribes: n(d.unsubscribes),
  }));
}

export interface OutreachContact {
  email: string;
  name: string;
  company: string | null;
  replies: Array<{ id: string; at: Date; text: string }>;
}

async function salesblinkGet(secret: string, path: string): Promise<any> {
  const res = await fetch('https://run.salesblink.io/api/public/v1.0.0' + path, { headers: { Authorization: secret }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`SalesBlink HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

/** Newest-first activity log (/sent, /replies): a plain array, 100 rows a page. */
async function salesblinkLog(secret: string, kind: 'sent' | 'replies', from: Date): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 50; page++) {
    const json = await salesblinkGet(secret, `/${kind}?per_page=100&page=${page}&from=${from.getTime()}`);
    const rows: any[] = Array.isArray(json) ? json : (json?.data ?? []);
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

/** Everyone SalesBlink has emailed or heard from since `from`, with names where the sequence has them. */
export async function salesblinkContacts(secret: string | null, from: Date): Promise<OutreachContact[]> {
  if (!secret) throw new Error('SalesBlink API key not configured');
  const sent = await salesblinkLog(secret, 'sent', from);
  const replies = await salesblinkLog(secret, 'replies', from);
  const people = new Map<string, OutreachContact>();
  const sequences = new Set<string>();
  for (const row of [...sent, ...replies]) {
    const email = String(row.email ?? '').trim().toLowerCase();
    if (!email.includes('@')) continue;
    if (!people.has(email)) people.set(email, { email, name: '', company: null, replies: [] });
    if (row.sequence) sequences.add(String(row.sequence));
  }
  for (const r of replies) {
    people.get(String(r.email ?? '').trim().toLowerCase())?.replies.push({ id: String(r.id), at: new Date(Number(r.time) || Date.now()), text: String(r.message ?? '').slice(0, 20000) });
  }
  for (const id of sequences) {
    for (let skip = 0; skip < 5000; ) {
      const json = await salesblinkGet(secret, `/sequences/${encodeURIComponent(id)}/leads?limit=500&skip=${skip}`);
      const rows: any[] = json?.data ?? [];
      for (const l of rows) {
        const person = people.get(String(l.email ?? '').trim().toLowerCase());
        if (!person) continue;
        person.name = [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || person.name;
        person.company = l.company_name || person.company;
      }
      skip += rows.length;
      if (!rows.length || skip >= (json?.total ?? 0)) break;
    }
  }
  return [...people.values()];
}

export interface SignalLead {
  id: string;
  name: string;
  company: string | null;
  designation: string | null;
  email: string | null;
  phone: string | null;
  note: string;
  interested: boolean;
}

/** Raised Hand (LinkedIn leads). Base URL as published on raisedhand.ai under Integrations, API. */
const RAISEDHAND_API = 'https://accomplished-avocet-324.convex.site';

async function raisedhandList(secret: string, path: string): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const url = new URL(RAISEDHAND_API + path);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Raised Hand HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json: any = await res.json();
    if (!Array.isArray(json?.data)) throw new Error('Raised Hand: unexpected response');
    out.push(...json.data);
    cursor = json.page?.next_cursor ?? null;
    if (!cursor || !json.data.length) break;
  }
  return out;
}

export async function raisedhandLeads(secret: string | null): Promise<SignalLead[]> {
  if (!secret) throw new Error('Raised Hand API key not configured');
  return (await raisedhandList(secret, '/v1/leads')).map((l) => {
    const business = l.business ?? {};
    const individual = business.entity_kind === 'individual';
    const person = l.contact?.person ?? {};
    const points: any[] = l.contact?.contact_points ?? [];
    const own = (p: any) => String(p.belongs_to_named_person).toLowerCase() === 'true';
    const email = points.find((p) => p.type === 'email' && own(p)) ?? points.find((p) => p.type === 'email');
    // A number that is not the person's own is only useful when the lead is the business itself.
    const phone = points.find((p) => p.type === 'phone' && own(p)) ?? (individual ? undefined : points.find((p) => p.type === 'phone'));
    return {
      id: String(l.lead_id),
      name: String(person.name || business.name || '').trim(),
      company: (individual ? l.engagement?.company : business.name) || null,
      designation: person.role || l.engagement?.title || null,
      email: email?.value ?? null,
      phone: phone?.value ?? null,
      note: [l.why_now || l.signal?.why, business.social_profile_url && `LinkedIn: ${business.social_profile_url}`, l.engagement?.post_url && `Post: ${l.engagement.post_url}`].filter(Boolean).join('\n'),
      interested: l.outcome === 'interested',
    };
  });
}

export async function raisedhandReplies(secret: string | null): Promise<Array<{ leadId: string; at: Date; text: string }>> {
  if (!secret) throw new Error('Raised Hand API key not configured');
  return (await raisedhandList(secret, '/v1/replies'))
    .filter((r) => r.lead_id)
    .map((r) => ({ leadId: String(r.lead_id), at: new Date(r.replied_at), text: String(r.text ?? '').slice(0, 20000) }))
    .filter((r) => !Number.isNaN(r.at.getTime()));
}
