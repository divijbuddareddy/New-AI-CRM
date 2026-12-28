import { resendProvider } from '../modules/integrations/providers';
/** Sales enhancements PRD: campaign dashboard, proposal values, next actions, demo logs, payment reminders. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createApp } from '../app.module';
import { Db } from '../db/db';
import { SalesService } from '../modules/sales/sales.service';
import { SettingsService } from '../core/settings.service';
import { hmacSha256, uuid } from '../common/util';

let app: INestApplication;
let db: Db;
const tokens: Record<string, string> = {};
const uid: Record<string, string> = {};
let n = 0;

const call = (who: string, method: 'get' | 'post' | 'patch' | 'put', path: string, body?: any) => {
  const r = request(app.getHttpServer())[method]('/api/v1' + path).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? r : r.send(body);
};
async function ok(p: request.Test, status = 200) {
  const r = await p;
  assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 600));
  return r.body.data;
}
const newLead = (who: string, extra: any = {}) => {
  n++;
  return ok(call(who, 'post', '/leads', { campaign_source: 'email', full_name: `Sales Lead ${n}`, email: `s${n}@sales.test`, phone: `+9196000${String(10000 + n)}`, ...extra }), 201);
};
const card = async (who: string, channel: string) => (await ok(call(who, 'get', '/dashboard/campaigns'))).channels.find((c: any) => c.channel === channel);

before(async () => {
  ({ app, db } = await createApp({ memory: true, demo: true, sampleData: false, worker: 'none', logger: false }));
  for (const who of ['founder', 'swedha', 'rahul', 'ops']) {
    const r = await request(app.getHttpServer()).post('/api/v1/auth/login').send({ email: `${who}@crm.local`, password: 'Password@123' });
    tokens[who] = r.body.data.access_token;
    uid[who] = r.body.data.user.id;
  }
});
after(async () => {
  await app?.close();
  await db?.close();
});

describe('Campaign dashboard and proposal values', () => {
  it('counts each channel separately and keeps quoted and closed values apart', async () => {
    const a = await newLead('swedha', { campaign_source: 'email' });
    await newLead('swedha', { campaign_source: 'whatsapp' });
    const missing = await call('swedha', 'patch', `/leads/${a.id}/sales`, { pipeline_stage: 'proposal_sent' });
    assert.equal(missing.status, 422);
    const sent = await ok(call('swedha', 'patch', `/leads/${a.id}/sales`, { pipeline_stage: 'proposal_sent', quoted_value: 100000 }));
    assert.equal(sent.payment_status, 'pending');
    const won = await ok(call('swedha', 'patch', `/leads/${a.id}/sales`, { pipeline_stage: 'closed_won', closed_value: 90000 }));
    assert.equal(won.quoted_value, 100000);
    assert.equal(won.closed_value, 90000);
    const email = await card('founder', 'email');
    assert.deepEqual([email.total, email.interested, email.proposals_sent, email.closed_value], [1, 1, 1, 90000]);
    const wa = await card('founder', 'whatsapp');
    assert.deepEqual([wa.total, wa.interested, wa.proposals_sent], [1, 0, 0]);
    assert.equal((await card('founder', 'linkedin')).total, 0);
    assert.equal((await ok(call('founder', 'get', '/leads?campaign_source=email&proposal_sent=1'))).total, 1);
    // No financial permission: values hidden.
    assert.equal((await ok(call('ops', 'get', `/leads/${a.id}`))).quoted_value, null);
  });

  it('a converted lead follows its deal', async () => {
    const l = await newLead('swedha', { campaign_source: 'linkedin' });
    const c = await ok(call('founder', 'post', `/leads/${l.id}/convert`, { allow_unqualified: true, amount: 50000 }));
    const blocked = await call('swedha', 'patch', `/leads/${l.id}/sales`, { pipeline_stage: 'demo_done' });
    assert.equal(blocked.status, 400);
    const p = await ok(call('founder', 'post', `/deals/${c.deal.id}/proposals`, { title: 'Quote', amount: 65000 }), 201);
    await ok(call('founder', 'post', `/proposals/${p.id}/actions`, { action: 'send' }));
    let lead = await ok(call('swedha', 'get', `/leads/${l.id}`));
    assert.deepEqual([lead.pipeline_stage, lead.quoted_value, lead.payment_status], ['proposal_sent', 65000, 'pending']);
    await ok(call('founder', 'post', `/deals/${c.deal.id}/won`, { confirm: true, final_value: 60000, win_evidence: 'Purchase order' }));
    lead = await ok(call('swedha', 'get', `/leads/${l.id}`));
    assert.deepEqual([lead.pipeline_stage, lead.quoted_value, lead.closed_value], ['closed_won', 65000, 60000]);
  });
});

describe('Next actions and demo logs', () => {
  it('assigns an action to a teammate, computes the date and filters by owner and due date', async () => {
    const l = await newLead('swedha');
    await ok(call('swedha', 'put', `/leads/${l.id}/next-action`, { step: 'Call back', owner_id: uid.rahul, due_in_days: 3 }));
    const seen = await ok(call('rahul', 'get', `/leads/${l.id}`));
    const action = seen.open_actions.find((a: any) => a.subject === 'Call back');
    assert.equal(action.owner_id, uid.rahul);
    const row = await db.one<any>('SELECT * FROM lead_actions WHERE id = ?', [action.id]);
    assert.deepEqual([row!.lead_id, row!.next_action_step, row!.action_owner_id, row!.status], [l.id, 'Call back', uid.rahul, 'open']);
    assert.ok(Math.abs(new Date(action.due_at).getTime() - Date.now() - 3 * 86400000) < 86400000);
    const mine = await ok(call('rahul', 'get', '/leads?action_owner_id=me&due_within_days=7&sort=next_action'));
    assert.deepEqual(mine.items.map((i: any) => i.id), [l.id]);
    assert.deepEqual([mine.items[0].action_owner_name, mine.items[0].action_step], ['Rahul', 'Call back']);
    await ok(call('swedha', 'put', `/leads/${l.id}/next-action`, { task_id: action.id, step: 'Send deck', owner_id: uid.swedha, due_date: '2030-01-05' }));
    const after_ = await ok(call('swedha', 'get', `/leads/${l.id}`));
    assert.equal(after_.open_actions.find((a: any) => a.id === action.id).subject, 'Send deck');
    await ok(call('swedha', 'get', '/leads?sort=action_owner'));
  });

  it('logs a demo and moves the lead to demo done', async () => {
    const l = await newLead('swedha');
    const future = await call('swedha', 'post', `/leads/${l.id}/demo-meetings`, { meeting_datetime: new Date(Date.now() + 86400000).toISOString(), notes: 'x y' });
    assert.equal(future.status, 422);
    await ok(call('swedha', 'post', `/leads/${l.id}/demo-meetings`, { meeting_datetime: new Date().toISOString(), notes: 'Showed the product' }), 201);
    const list = await ok(call('swedha', 'get', `/leads/${l.id}/demo-meetings`));
    assert.deepEqual([list.length, list[0].source], [1, 'manual']);
    assert.equal((await ok(call('swedha', 'get', `/leads/${l.id}`))).pipeline_stage, 'demo_done');
  });
});

describe('Campaign feed and required channel', () => {
  it('rejects a manual lead without a channel', async () => {
    const r = await call('swedha', 'post', '/leads', { full_name: 'No Channel', email: 'nochannel@sales.test' });
    assert.equal(r.status, 422);
  });

  it('creates a lead from a channel feed once and marks interest on the next call', async () => {
    const key = await ok(call('founder', 'post', '/admin/api-keys', { name: 'LinkedIn tool', scopes: ['lead.intake', 'lead.create'] }), 201);
    const send = (body: any) => request(app.getHttpServer()).post('/api/v1/intake/campaigns/linkedin').set('X-Api-Key', key.api_key).send(body);
    const before = (await card('founder', 'linkedin')).total;
    const first = await ok(send({ full_name: 'Feed Person', email: 'feed@sales.test' }), 201);
    const second = await ok(send({ full_name: 'Feed Person', email: 'feed@sales.test', interested: true }), 201);
    assert.deepEqual([first.created, second.created, second.id], [true, false, first.id]);
    const after_ = await card('founder', 'linkedin');
    assert.equal(after_.total, before + 1);
    assert.equal((await ok(call('founder', 'get', `/leads/${first.id}`))).pipeline_stage, 'interested');
  });
});

describe('Payment reminders', () => {
  it('sends only when enabled and due, respects the cap and stops once paid', async () => {
    const sales = app.get(SalesService);
    const settings = app.get(SettingsService);
    const l = await newLead('swedha');
    await ok(call('swedha', 'patch', `/leads/${l.id}/sales`, { pipeline_stage: 'proposal_sent', quoted_value: 1000, payment_link: 'https://pay.example/abc' }));
    const age = () => db.query(`UPDATE leads SET proposal_sent_at = now() - interval '10 days' WHERE id = ?`, [l.id]);
    const ageLogs = () => db.query(`UPDATE payment_reminder_logs SET sent_at = now() - interval '10 days' WHERE lead_id = ?`, [l.id]);
    await age();
    assert.equal((await sales.sendDueReminders()).sent, 0, 'disabled by default');
    const cfg = await settings.get('payment_reminders');
    await ok(call('founder', 'put', '/config/settings/payment_reminders', { value: { ...cfg, enabled: true, max_reminders: 2 } }));
    assert.equal((await sales.sendDueReminders()).sent, 0, 'no email connection');
    await db.query(`INSERT INTO integration_connections (id, kind, provider, name) VALUES (?, 'email', 'console', 'Test mail')`, [uuid()]);
    assert.equal((await sales.sendDueReminders()).sent, 1);
    assert.equal((await sales.sendDueReminders()).sent, 0, 'not due again yet');
    await ageLogs();
    assert.equal((await sales.sendDueReminders()).sent, 1);
    await ageLogs();
    assert.equal((await sales.sendDueReminders()).sent, 0, 'capped');
    await ok(call('founder', 'put', '/config/settings/payment_reminders', { value: { ...cfg, enabled: true, max_reminders: 5 } }));
    await ok(call('swedha', 'patch', `/leads/${l.id}/sales`, { payment_status: 'paid' }));
    assert.equal((await sales.sendDueReminders()).sent, 0, 'paid');
    const log = await ok(call('swedha', 'get', `/leads/${l.id}/payment-reminders`));
    assert.equal(log.items.length, 2);
  });
});

describe('Meeting reminders', () => {
  it('reminds the client once per meeting time, only when enabled', async () => {
    const sales = app.get(SalesService);
    const settings = app.get(SettingsService);
    const l = await newLead('swedha');
    const at = new Date(Date.now() + 3 * 3600000).toISOString();
    const made = await ok(call('swedha', 'post', '/tasks', { subject: 'Meet client', task_type: 'meeting', reference_type: 'lead', reference_id: l.id, due_at: at }), 201);
    const taskId = made.task?.id ?? made.id;
    assert.equal((await sales.sendMeetingReminders()).sent, 0, 'disabled by default');
    const cfg = await settings.get('meeting_reminders');
    await ok(call('founder', 'put', '/config/settings/meeting_reminders', { value: { ...cfg, enabled: true } }));
    assert.equal((await sales.sendMeetingReminders()).sent, 1);
    assert.equal((await sales.sendMeetingReminders()).sent, 0, 'already reminded');
    await db.query(`UPDATE tasks SET due_at = now() + interval '5 hours' WHERE id = ?`, [taskId]);
    assert.equal((await sales.sendMeetingReminders()).sent, 1, 'rescheduled');
    const lead = await db.one<any>('SELECT first_response_at FROM leads WHERE id = ?', [l.id]);
    assert.equal(lead!.first_response_at, null, 'an automatic reminder is not a human response');
  });
});

describe('Outreach numbers and logged meeting time', () => {
  it('pulls SalesBlink daily totals onto the email card without double counting', async () => {
    const conn = await ok(call('founder', 'post', '/integrations', { kind: 'outreach', provider: 'salesblink', name: 'SalesBlink', secret: 'test-key' }), 201);
    const day = new Date().toISOString().slice(0, 10);
    const realFetch = global.fetch;
    let sentKey = '';
    global.fetch = (async (url: any, init: any) => {
      assert.match(String(url), /run\.salesblink\.io\/api\/public\/v1\.0\.0\/analytics\/daily/);
      sentKey = init.headers.Authorization;
      return new Response(JSON.stringify({ success: true, data: [{ date: day, sent: 40, opens: 12, clicks: 3, replies: 2 }] }), { status: 200 });
    }) as typeof fetch;
    try {
      assert.equal((await ok(call('founder', 'post', `/integrations/${conn.id}/test`))).ok, true);
      await ok(call('founder', 'post', `/integrations/${conn.id}/test`));
    } finally {
      global.fetch = realFetch;
    }
    assert.equal(sentKey, 'test-key');
    const email = (await ok(call('founder', 'get', `/dashboard/campaigns?from=${day}&to=${day}`))).channels.find((c: any) => c.channel === 'email');
    assert.deepEqual(email.activity, { sent: 40, opens: 12, clicks: 3, replies: 2 });
    assert.equal((await card('founder', 'linkedin') as any).activity, null);
  });

  it('keeps the date and time given for a logged meeting', async () => {
    const l = await newLead('swedha');
    const when = new Date(Date.now() - 2 * 86400000).toISOString();
    const act = await ok(call('swedha', 'post', '/activities', { activity_type: 'meeting', reference_type: 'lead', reference_id: l.id, occurred_at: when, next_action: { subject: 'Follow up', due_at: new Date(Date.now() + 86400000).toISOString() } }), 201);
    const row = await db.one<any>('SELECT occurred_at FROM activities WHERE id = ?', [act.activity?.id ?? act.id]);
    assert.equal(new Date(row!.occurred_at).toISOString(), when);
  });
});

describe('Outreach lead import', () => {
  it('adds emailed contacts once, keeps replies, and only when switched on', async () => {
    const conn = await ok(call('founder', 'post', '/integrations', { kind: 'outreach', provider: 'salesblink', name: 'Import', secret: 'k' }), 201);
    const realFetch = global.fetch;
    global.fetch = (async (url: any) => {
      const u = String(url);
      const json = u.includes('/analytics/daily') ? { success: true, data: [] }
        : u.includes('/sent') ? [{ id: 's1', email: 'New.Person@x.test', sequence: 'q' }, { id: 's2', email: 'quiet@x.test', sequence: 'q' }]
        : u.includes('/replies') ? [{ id: 'r1', email: 'new.person@x.test', message: 'Tell me more', time: Date.now() - 1000 }]
        : { data: [{ email: 'new.person@x.test', first_name: 'New', last_name: 'Person', company_name: 'Acme' }], total: 1 };
      return new Response(JSON.stringify(json), { status: 200 });
    }) as typeof fetch;
    const count = async () => (await db.one<any>(`SELECT count(*)::int AS c FROM leads WHERE source_detail = 'SalesBlink'`))!.c;
    try {
      await ok(call('founder', 'post', `/integrations/${conn.id}/test`));
      assert.equal(await count(), 0, 'off unless configured');
      await ok(call('founder', 'patch', `/integrations/${conn.id}`, { config: { import_leads: true } }));
      await ok(call('founder', 'post', `/integrations/${conn.id}/test`));
      await ok(call('founder', 'post', `/integrations/${conn.id}/test`));
    } finally {
      global.fetch = realFetch;
    }
    assert.equal(await count(), 2);
    const lead = await db.one<any>(`SELECT id, full_name, company_name, campaign_source, pipeline_stage FROM leads WHERE email_normalized = 'new.person@x.test'`);
    assert.deepEqual([lead!.full_name, lead!.company_name, lead!.campaign_source, lead!.pipeline_stage], ['New Person', 'Acme', 'email', 'new']);
    assert.equal((await db.one<any>(`SELECT count(*)::int AS c FROM activities WHERE provider = 'salesblink' AND reference_id = ?`, [lead!.id]))!.c, 1);
  });
});

describe('WhatsApp interest', () => {
  it('counts a tap on Interested, once per person, and ignores Not interested', async () => {
    await ok(call('founder', 'post', '/integrations', { kind: 'whatsapp', provider: 'meta_whatsapp', name: 'WA', secret: JSON.stringify({ app_secret: 'shh' }) }), 201);
    let i = 0;
    const receive = async (from: string, message: any) => {
      const body = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ profile: { name: 'Wa Person' } }], messages: [{ id: `wamid.${++i}`, from, ...message }] } }] }] });
      const r = await request(app.getHttpServer()).post('/api/v1/webhooks/meta_whatsapp').set('Content-Type', 'application/json').set('X-Hub-Signature-256', 'sha256=' + hmacSha256('shh', body)).send(body);
      assert.ok(r.status < 300, JSON.stringify(r.body));
    };
    const before = await card('founder', 'whatsapp');
    await receive('919700000001', { type: 'button', button: { text: 'Interested' } });
    await receive('919700000001', { type: 'interactive', interactive: { button_reply: { title: "I'm interested!" } } });
    await receive('919700000002', { type: 'button', button: { text: 'Not interested' } });
    const now = await card('founder', 'whatsapp');
    assert.deepEqual([now.total - before.total, now.interested - before.interested], [2, 1]);
    await db.query(`UPDATE integration_connections SET config = '{"leads_only_interested": true}' WHERE provider = 'meta_whatsapp'`);
    await receive('919700000003', { type: 'text', text: { body: 'Hello, what is the price?' } });
    assert.equal((await card('founder', 'whatsapp')).total, now.total, 'a plain message is not a lead');
    await receive('919700000003', { type: 'button', button: { text: 'Interested' } });
    const last = await card('founder', 'whatsapp');
    assert.deepEqual([last.total - now.total, last.interested - now.interested], [1, 1]);
  });
});

describe('Raised Hand LinkedIn leads', () => {
  it('imports each lead once, including ones with no email or phone', async () => {
    const conn = await ok(call('founder', 'post', '/integrations', { kind: 'outreach', provider: 'raisedhand', name: 'RH', secret: 'rh' }), 201);
    const lead = (id: string, name: string, extra: any = {}) => ({ lead_id: id, business: { name, entity_kind: 'individual' }, contact: { person: { name }, contact_points: [] }, engagement: { company: 'Acme' }, ...extra });
    const realFetch = global.fetch;
    global.fetch = (async (url: any) => {
      const u = new URL(String(url));
      const data = u.pathname === '/v1/replies'
        ? [{ lead_id: 'b', replied_at: '2026-12-01T10:00:00Z', text: 'Yes please' }]
        : u.searchParams.get('cursor') ? [lead('b', 'No Contact', { outcome: 'interested' })]
        : [lead('a', 'Has Email', { contact: { person: { name: 'Has Email' }, contact_points: [{ type: 'email', value: 'rh@x.test' }] } })];
      return new Response(JSON.stringify({ data, page: { next_cursor: u.pathname === '/v1/leads' && !u.searchParams.get('cursor') ? 'n' : null } }), { status: 200 });
    }) as typeof fetch;
    const before = await card('founder', 'linkedin');
    try {
      const first = await ok(call('founder', 'post', `/integrations/${conn.id}/test`));
      assert.match(first.message, /2 new lead\(s\), 0 skipped/);
      assert.match((await ok(call('founder', 'post', `/integrations/${conn.id}/test`))).message, /0 new lead/);
    } finally {
      global.fetch = realFetch;
    }
    const now = await card('founder', 'linkedin');
    assert.deepEqual([now.total - before.total, now.interested - before.interested], [2, 1]);
  });
});

describe('Resend email', () => {
  it('sends the message in the shape Resend expects', async () => {
    const realFetch = global.fetch;
    let sent: any;
    global.fetch = (async (url: any, init: any) => {
      sent = { url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ id: 're_1' }), { status: 200 });
    }) as typeof fetch;
    try {
      const r = await resendProvider.send({ to: 'a@x.test', subject: 'Hi', body: 'Body' }, { from_email: 's@x.test', from_name: 'Sales' }, 'k');
      assert.equal(r.provider_message_id, 're_1');
    } finally {
      global.fetch = realFetch;
    }
    assert.deepEqual(sent, { url: 'https://api.resend.com/emails', auth: 'Bearer k', body: { from: 'Sales <s@x.test>', to: ['a@x.test'], subject: 'Hi', text: 'Body' } });
  });
});
