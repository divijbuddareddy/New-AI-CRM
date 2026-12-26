/**
 * Automated acceptance tests (PRD AT-001 .. AT-014).
 *
 * One in-memory application (PGlite, demo seed) is created for the whole file. The background worker is
 * NOT started; tests call WorkerService.drain() explicitly whenever automations (outbox -> rules -> jobs)
 * should run, so every assertion is deterministic. Each test creates its own leads/deals rather than
 * relying on specific demo records.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createApp } from '../app.module';
import { Db } from '../db/db';
import { WorkerService } from '../core/worker.service';
import { JobsService } from '../core/jobs.service';
import { ActivitiesService } from '../modules/activities/activities.service';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { AiToolbox } from '../modules/ai/ai.tools';
import { loadAuthUser } from '../common/auth';
import { parseCsv } from '../common/csv';

const PASSWORD = 'Password@123';
const LOGINS = {
  founder: 'founder@crm.local',
  manager: 'manager@crm.local',
  swedha: 'swedha@crm.local',
  rahul: 'rahul@crm.local',
  ops: 'ops@crm.local',
  finance: 'finance@crm.local',
  admin: 'admin@crm.local',
} as const;
type Who = keyof typeof LOGINS;

let app: INestApplication;
let db: Db;
let server: any;
const tokens: Partial<Record<Who, string>> = {};
const uid: Partial<Record<Who, string>> = {};
let services: Array<{ id: string; slug: string }> = [];
let sources: Array<{ id: string; slug: string }> = [];

// ------------------------------------------------------------------ helpers
const PREFIX = '/api/v1';
function api(who: Who) {
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p: string, q?: Record<string, any>) => auth(request(server).get(PREFIX + p).query(clean(q ?? {}))),
    post: (p: string, body: any = {}) => auth(request(server).post(PREFIX + p).send(body)),
    patch: (p: string, body: any = {}) => auth(request(server).patch(PREFIX + p).send(body)),
    put: (p: string, body: any = {}) => auth(request(server).put(PREFIX + p).send(body)),
  };
}
function clean(q: Record<string, any>) {
  return Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}
function expectStatus(res: request.Response, status: number | number[], ctx = '') {
  const ok = Array.isArray(status) ? status.includes(res.status) : res.status === status;
  assert.ok(ok, `${ctx} expected HTTP ${status}, got ${res.status}: ${JSON.stringify(res.body).slice(0, 800)}`);
}
let counter = 0;
function tag() {
  counter++;
  return `t${Date.now().toString(36)}${counter}${Math.random().toString(36).slice(2, 6)}`;
}
function uniquePhone() {
  // +91 98xxxxxxxx, unique per call
  const n = String(10000000 + ((Date.now() + counter * 7919 + Math.floor(Math.random() * 1e6)) % 89999999)).slice(0, 8);
  counter++;
  return `+9197${n}`;
}
const drain = () => app.get(WorkerService).drain();
const serviceId = (slug = 'ai_automation') => services.find((s) => s.slug === slug)!.id;
const sourceId = (slug: string) => sources.find((s) => s.slug === slug)!.id;
const tomorrow = () => new Date(Date.now() + 86400000).toISOString();
const isoDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

async function createLead(who: Who, extra: Record<string, any> = {}) {
  const t = tag();
  const body = {
    full_name: `Lead ${t}`,
    campaign_source: 'email',
    email: `${t}@acceptance.test`,
    phone: uniquePhone(),
    company_name: `Company ${t}`,
    ...extra,
  };
  const res = await api(who).post('/leads', body);
  expectStatus(res, 201, `create lead as ${who}`);
  return { lead: res.body.data, tag: t, body };
}

/** Lead that satisfies the qualification policy (service + problem + timeline), moved to Qualified. */
async function qualifiedLead(who: Who, extra: Record<string, any> = {}) {
  const r = await createLead(who, {
    service_category_id: serviceId(),
    qualification: { problem: 'Manual invoice processing is slow', timeline: '1-3 months' },
    ...extra,
  });
  const s = await api(who).post(`/leads/${r.lead.id}/status`, { status: 'qualified' });
  expectStatus(s, 200, 'qualify lead');
  assert.equal(s.body.data.lifecycle_status, 'qualified');
  return r;
}

async function convertedDeal(who: Who, convertBody: Record<string, any> = {}) {
  const r = await qualifiedLead(who);
  const c = await api(who).post(`/leads/${r.lead.id}/convert`, convertBody);
  expectStatus(c, 200, 'convert lead');
  return { ...r, conversion: c.body.data, deal: c.body.data.deal };
}

async function count(sql: string, params: any[] = []): Promise<number> {
  return (await db.one<any>(`SELECT count(*)::int AS c FROM (${sql}) x`, params))!.c;
}

// ------------------------------------------------------------------ lifecycle
before(async () => {
  const created = await createApp({ memory: true, demo: true, worker: 'none', logger: false });
  app = created.app;
  db = created.db;
  server = app.getHttpServer();
  for (const [who, email] of Object.entries(LOGINS) as Array<[Who, string]>) {
    const res = await request(server).post(`${PREFIX}/auth/login`).send({ email, password: PASSWORD });
    expectStatus(res, 200, `login ${email}`);
    assert.ok(res.body.data.access_token, 'access token returned');
    tokens[who] = res.body.data.access_token;
    uid[who] = res.body.data.user.id;
  }
  services = await db.query('SELECT id, slug FROM service_categories');
  sources = await db.query('SELECT id, slug FROM lead_sources');
});

after(async () => {
  await app?.close();
  await db?.close();
});

// ================================================================== AT-001
describe('AT-001 New lead creation', () => {
  it('saves a valid lead with source and audit timestamp, then AUTO-001 assigns an owner and queues it', async () => {
    const { lead, tag: t } = await createLead('ops', { source_id: sourceId('website'), service_category_id: serviceId() });
    assert.equal(lead.owner_id, null, 'ops-created lead starts unassigned');
    assert.equal(lead.lifecycle_status, 'new');
    assert.equal(lead.source_id, sourceId('website'));
    assert.ok(lead.created_at, 'created_at timestamp');
    assert.ok(lead.sla_due_at, 'first-response SLA clock started');

    // Audit trail: who created it and when
    const audit = await db.one<any>(`SELECT * FROM audit_logs WHERE entity_type = 'lead' AND entity_id = ? AND action = 'created'`, [lead.id]);
    assert.ok(audit, 'audit_logs row for creation');
    assert.equal(audit.actor_id, uid.ops);
    assert.ok(audit.occurred_at instanceof Date || typeof audit.occurred_at === 'string');

    // Before automation runs it sits in the unassigned queue
    const unassigned = await api('manager').get('/leads', { view: 'unassigned', q: t });
    expectStatus(unassigned, 200);
    assert.equal(unassigned.body.data.total, 1);

    await drain();

    const after = await api('founder').get(`/leads/${lead.id}`);
    expectStatus(after, 200);
    const l = after.body.data;
    assert.ok([uid.swedha, uid.rahul].includes(l.owner_id), 'owner set by AUTO-001 round robin');
    assert.equal(l.source.slug, 'website', 'source preserved');
    assert.equal(l.channel, 'website', 'AUTO-002 recorded the digital channel');
    assert.equal(l.lifecycle_status, 'new');
    assert.ok(l.assignment_history.some((h: any) => h.new_owner_id === l.owner_id && /AUTO-001/.test(h.reason ?? '')), 'assignment by rule recorded');

    // Correct queues: out of unassigned, into the owner's active queue, with a first-contact task + notification
    const un2 = await api('manager').get('/leads', { view: 'unassigned', q: t });
    assert.equal(un2.body.data.total, 0);
    const ownerWho: Who = l.owner_id === uid.swedha ? 'swedha' : 'rahul';
    const mine = await api(ownerWho).get('/leads', { view: 'my_active', q: t });
    expectStatus(mine, 200);
    assert.equal(mine.body.data.total, 1);
    assert.equal(mine.body.data.items[0].source_name, 'Website');
    const tasks = await api(ownerWho).get('/tasks', { reference_type: 'lead', reference_id: lead.id });
    assert.equal(tasks.body.data.total, 1, 'first-contact task created');
    assert.equal(tasks.body.data.items[0].owner_id, l.owner_id);
    assert.ok(l.next_action_at, 'next action denormalised from the task');
    const notes = await api(ownerWho).get('/notifications');
    assert.ok(notes.body.data.items.some((n: any) => n.entity_id === lead.id), 'owner notified');
  });

  it('rejects a lead without mandatory fields', async () => {
    const res = await api('ops').post('/leads', { campaign_source: 'email', full_name: 'No Contact Details' });
    expectStatus(res, 422);
    assert.equal(res.body.success, false);
    assert.ok(res.body.errors.some((e: any) => e.field === 'email'));
  });
});

// ================================================================== AT-002
describe('AT-002 Duplicate warning', () => {
  it('warns on same normalised email or phone and creates no silent duplicate', async () => {
    const t = tag();
    const email = `Dup.${t}@Example.COM`;
    const phone = `+91 98${String(Date.now()).slice(-3)} ${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`;
    const first = await api('ops').post('/leads', { campaign_source: 'email', full_name: `Original ${t}`, email, phone });
    expectStatus(first, 201);
    const original = first.body.data;

    // Same email, different case and surrounding spaces
    const byEmail = await api('ops').post('/leads', { campaign_source: 'email', full_name: `Copy ${t}`, email: `  dup.${t}@example.com  ` });
    expectStatus(byEmail, 409, 'duplicate email');
    assert.ok(byEmail.body.errors.some((m: any) => m.id === original.id && m.match.includes('email')), 'returns the matching lead');

    // Same phone, different formatting (national format with leading 0 and dashes)
    const digits = original.phone_normalized.replace('+91', '');
    const byPhone = await api('ops').post('/leads', { campaign_source: 'email', full_name: `Copy2 ${t}`, phone: `0${digits.slice(0, 5)}-${digits.slice(5)}` });
    expectStatus(byPhone, 409, 'duplicate phone');
    assert.ok(byPhone.body.errors.some((m: any) => m.id === original.id && m.match.includes('phone')));

    // Pre-check endpoint shows the same matches
    const pre = await api('ops').get('/leads/duplicates', { email: email.toUpperCase() });
    expectStatus(pre, 200);
    assert.ok(pre.body.data.some((m: any) => m.id === original.id));

    assert.equal(await count(`SELECT 1 FROM leads WHERE email_normalized = ?`, [`dup.${t}@example.com`]), 1, 'no silent duplicate');

    // Explicit confirmation creates a new lead (user decision, not silent)
    const confirmed = await api('ops').post('/leads', { campaign_source: 'email', full_name: `Confirmed ${t}`, email: `dup.${t}@example.com`, confirm_not_duplicate: true });
    expectStatus(confirmed, 201);
  });

  it('automated intake creates the lead but flags it possible_duplicate_of', async () => {
    const key = await api('admin').post('/admin/api-keys', { name: 'Acceptance intake', scopes: ['lead.intake'] });
    expectStatus(key, 201, 'create api key');
    const apiKey = key.body.data.api_key;
    const t = tag();
    const first = await api('ops').post('/leads', { campaign_source: 'email', full_name: `Web ${t}`, email: `web.${t}@example.com` });
    expectStatus(first, 201);

    const res = await request(server).post(`${PREFIX}/intake/leads`).set('X-Api-Key', apiKey).send({ full_name: `Web Again ${t}`, email: ` WEB.${t}@Example.com`, source: 'website' });
    expectStatus(res, 201, 'intake');
    assert.equal(res.body.data.possible_duplicate, true);
    const row = await db.one<any>('SELECT * FROM leads WHERE id = ?', [res.body.data.id]);
    assert.equal(row.possible_duplicate_of, first.body.data.id);
    const queue = await api('ops').get('/leads', { view: 'possible_duplicates', q: t });
    assert.ok(queue.body.data.items.some((l: any) => l.id === row.id), 'appears in duplicate review queue');

    // The API key is scoped: it cannot read leads
    const denied = await request(server).get(`${PREFIX}/leads`).set('X-Api-Key', apiKey);
    expectStatus(denied, 403);
  });
});

// ================================================================== AT-003
describe('AT-003 Assignment audit', () => {
  it('retains previous owner, new owner, actor, time and reason', async () => {
    const { lead } = await createLead('manager', { owner_id: uid.swedha });
    assert.equal(lead.owner_id, uid.swedha);
    const before = Date.now();
    const res = await api('manager').post(`/leads/${lead.id}/assign`, { owner_id: uid.rahul, reason: 'Rebalancing workload' });
    expectStatus(res, 200);
    assert.equal(res.body.data.owner_id, uid.rahul);

    const rows = await db.query<any>('SELECT * FROM lead_assignment_history WHERE lead_id = ? ORDER BY assigned_at', [lead.id]);
    const h = rows.find((r) => r.previous_owner_id === uid.swedha);
    assert.ok(h, 'history row for the reassignment');
    assert.equal(h.new_owner_id, uid.rahul);
    assert.equal(h.assigned_by, uid.manager);
    assert.equal(h.reason, 'Rebalancing workload');
    assert.ok(new Date(h.assigned_at).getTime() >= before - 5000);

    const detail = await api('manager').get(`/leads/${lead.id}`);
    const hist = detail.body.data.assignment_history.find((x: any) => x.id === h.id);
    assert.equal(hist.previous_owner_name, 'Swedha');
    assert.equal(hist.new_owner_name, 'Rahul');
    assert.equal(hist.assigned_by_name, 'Sales Manager');

    const audit = await db.one<any>(`SELECT * FROM audit_logs WHERE entity_id = ? AND action = 'assigned'`, [lead.id]);
    assert.equal(audit.actor_id, uid.manager);
    assert.equal(audit.reason, 'Rebalancing workload');
    assert.equal(audit.before_json.owner_id, uid.swedha);
    assert.equal(audit.after_json.owner_id, uid.rahul);

    // Previous owner loses access, new owner is notified
    expectStatus(await api('swedha').get(`/leads/${lead.id}`), 404);
    const n = await api('rahul').get('/notifications');
    assert.ok(n.body.data.items.some((x: any) => x.entity_id === lead.id && x.type === 'lead_assigned'));
  });
});

// ================================================================== AT-004
describe('AT-004 Follow-up enforcement', () => {
  it('flags active leads without a next action and lets a manager filter them', async () => {
    const { lead, tag: t } = await createLead('swedha');
    assert.equal(lead.owner_id, uid.swedha);
    const own = await api('swedha').get('/leads', { q: t });
    assert.equal(own.body.data.items[0].missing_next_action, true, 'flagged on the list row');

    const view = await api('manager').get('/leads', { view: 'missing_next_action', q: t });
    expectStatus(view, 200);
    assert.equal(view.body.data.total, 1, 'manager sees it in the missing-next-action view');
    const all = await api('manager').get('/leads', { view: 'missing_next_action', page_size: 200 });
    assert.ok(all.body.data.items.every((l: any) => l.missing_next_action === true), 'every row in the view is flagged');

    // Scheduling a next action clears the flag
    const task = await api('swedha').post('/tasks', { subject: 'Call back', task_type: 'call', reference_type: 'lead', reference_id: lead.id, due_at: tomorrow() });
    expectStatus(task, 201);
    const view2 = await api('manager').get('/leads', { view: 'missing_next_action', q: t });
    assert.equal(view2.body.data.total, 0);

    // A documented exception also satisfies the rule
    const { lead: l2, tag: t2 } = await createLead('swedha');
    const patched = await api('swedha').patch(`/leads/${l2.id}`, { version: l2.version, next_action_exception: 'Waiting for client budget approval' });
    expectStatus(patched, 200);
    assert.equal((await api('manager').get('/leads', { view: 'missing_next_action', q: t2 })).body.data.total, 0);
  });
});

// ================================================================== AT-005
describe('AT-005 Task completion', () => {
  it('records outcome, actor and time and creates the next action in the same call', async () => {
    const { lead } = await createLead('swedha');
    const t = await api('swedha').post('/tasks', { subject: 'Intro call', task_type: 'call', reference_type: 'lead', reference_id: lead.id, due_at: tomorrow() });
    expectStatus(t, 201);
    const nextDue = new Date(Date.now() + 3 * 86400000).toISOString();
    const res = await api('swedha').post(`/tasks/${t.body.data.id}/complete`, {
      outcome: 'Connected',
      notes: 'Discussed requirements',
      next_action: { subject: 'Send capability deck', due_at: nextDue, task_type: 'email' },
    });
    expectStatus(res, 200);
    const done = res.body.data.task;
    assert.equal(done.status, 'done');
    assert.equal(done.outcome, 'Connected');
    assert.equal(done.outcome_notes, 'Discussed requirements');
    assert.equal(done.completed_by, uid.swedha);
    assert.ok(done.completed_at);
    const next = res.body.data.next_task;
    assert.ok(next, 'next task created');
    assert.equal(next.subject, 'Send capability deck');
    assert.equal(next.reference_id, lead.id);
    assert.equal(next.status, 'open');

    const l = (await api('swedha').get(`/leads/${lead.id}`)).body.data;
    assert.equal(l.next_action, 'Send capability deck');
    assert.equal(new Date(l.next_action_at).toISOString(), nextDue);
    assert.ok(l.first_response_at, 'completed call counts as the first response');
    assert.equal(l.lifecycle_status, 'attempting_contact');
    const tl = (await api('swedha').get(`/leads/${lead.id}/timeline`)).body.data;
    const act = tl.activities.find((a: any) => a.task_id === done.id);
    assert.ok(act, 'completion logged on the timeline');
    assert.equal(act.outcome, 'Connected');
    assert.equal(act.actor_id, uid.swedha);

    // Cannot complete twice
    expectStatus(await api('swedha').post(`/tasks/${done.id}/complete`, { outcome: 'Connected' }), 400);
    // Outcome is mandatory
    expectStatus(await api('swedha').post(`/tasks/${next.id}/complete`, {}), 422);
  });
});

// ================================================================== AT-006
describe('AT-006 Lead conversion', () => {
  it('creates exactly one deal, contact and organization, preserving timeline and source; idempotent', async () => {
    const { lead } = await qualifiedLead('swedha', { source_id: sourceId('referral') });
    const call = await api('swedha').post('/activities', { activity_type: 'call', reference_type: 'lead', reference_id: lead.id, outcome: 'Connected', subject: 'Qualification call' });
    expectStatus(call, 201);

    const c1 = await api('swedha').post(`/leads/${lead.id}/convert`, { amount: 300000 });
    expectStatus(c1, 200);
    const r1 = c1.body.data;
    assert.equal(r1.idempotent_replay, false);
    assert.ok(r1.deal && r1.contact && r1.organization);
    assert.equal(r1.deal.lead_id, lead.id);
    assert.equal(r1.deal.primary_contact_id, r1.contact.id);
    assert.equal(r1.deal.organization_id, r1.organization.id);
    assert.equal(r1.contact.email_normalized, lead.email_normalized);
    assert.equal(r1.organization.company_name, lead.company_name);

    const c2 = await api('swedha').post(`/leads/${lead.id}/convert`, { amount: 300000 });
    expectStatus(c2, 200);
    assert.equal(c2.body.data.idempotent_replay, true);
    assert.equal(c2.body.data.deal.id, r1.deal.id);

    assert.equal(await count('SELECT 1 FROM deals WHERE lead_id = ?', [lead.id]), 1, 'exactly one deal');
    assert.equal(await count('SELECT 1 FROM contacts WHERE email_normalized = ?', [lead.email_normalized]), 1, 'exactly one contact');
    assert.equal(await count('SELECT 1 FROM organizations WHERE name_normalized = ?', [r1.organization.name_normalized]), 1, 'exactly one organization');

    const l = (await api('swedha').get(`/leads/${lead.id}`)).body.data;
    assert.equal(l.lifecycle_status, 'converted');
    assert.equal(l.converted_deal_id, r1.deal.id);
    assert.equal(l.source.slug, 'referral', 'lead source untouched');

    const deal = (await api('swedha').get(`/deals/${r1.deal.id}`)).body.data;
    assert.equal(deal.lead.id, lead.id);
    assert.equal(deal.lead.source_name, 'Referral / BNI', 'source visible on the deal');
    const tl = (await api('swedha').get(`/deals/${r1.deal.id}/timeline`)).body.data;
    assert.ok(tl.activities.some((a: any) => a.id === call.body.data.activity.id), 'lead timeline preserved on the deal');
    assert.ok(tl.activities.some((a: any) => a.activity_type === 'enquiry'), 'original enquiry preserved');
  });

  it('rejects conversion of a lead that is not qualified', async () => {
    const { lead } = await createLead('swedha');
    expectStatus(await api('swedha').post(`/leads/${lead.id}/convert`, {}), 422);
    assert.equal(await count('SELECT 1 FROM deals WHERE lead_id = ?', [lead.id]), 0);
  });
});

// ================================================================== AT-007
describe('AT-007 Stage validation', () => {
  it('rejects moves with incomplete criteria and records history for accepted moves', async () => {
    const { deal } = await convertedDeal('swedha', { amount: 150000 });
    const d0 = (await api('swedha').get(`/deals/${deal.id}`)).body.data;
    const stage = (slug: string) => d0.stages.find((s: any) => s.slug === slug);
    assert.equal(d0.stage_slug, 'discovery_scheduled');

    // Skipping ahead requires the cumulative criteria (meeting logged)
    const bad = await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: stage('scope_design').id });
    expectStatus(bad, 422);
    assert.ok(bad.body.errors.some((e: any) => e.field === 'meeting_logged'));
    // Proposal Sent requires a sent proposal and close date
    const bad2 = await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: stage('proposal_sent').id });
    expectStatus(bad2, 422);
    const fields = bad2.body.errors.map((e: any) => e.field);
    for (const f of ['meeting_logged', 'scope_summary', 'proposal_sent', 'expected_close_at']) assert.ok(fields.includes(f), `missing ${f} reported`);
    const unchanged = (await api('swedha').get(`/deals/${deal.id}`)).body.data;
    assert.equal(unchanged.stage_id, d0.stage_id, 'rejected move does not change the stage');
    assert.equal(unchanged.stage_history.length, 1);

    // Satisfy the criteria and move
    expectStatus(await api('swedha').post('/activities', { activity_type: 'meeting', reference_type: 'deal', reference_id: deal.id, outcome: 'Meeting Held' }), 201);
    const ok = await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: stage('scope_design').id, reason: 'Discovery done' });
    expectStatus(ok, 200);
    assert.equal(ok.body.data.stage_id, stage('scope_design').id);
    assert.equal(ok.body.data.probability, stage('scope_design').probability);

    const d1 = (await api('swedha').get(`/deals/${deal.id}`)).body.data;
    const h = d1.stage_history.find((x: any) => x.to_stage_id === stage('scope_design').id);
    assert.ok(h, 'stage history row');
    assert.equal(h.from_stage_id, d0.stage_id);
    assert.equal(h.changed_by, uid.swedha);
    assert.equal(h.reason, 'Discovery done');

    // Won/Lost are not reachable through a plain stage move
    expectStatus(await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: d0.stages.find((s: any) => s.is_won).id }), 400);
  });
});

// ================================================================== AT-008
describe('AT-008 Won/lost controls', () => {
  async function openTotals() {
    const fc = (await api('founder').get('/pipeline/forecast')).body.data;
    const forecastDeals = fc.months.reduce((a: number, m: any) => a + m.deals, 0);
    const forecastAmount = fc.months.reduce((a: number, m: any) => a + m.amount, 0);
    const open = (await api('founder').get('/deals', { view: 'open', page_size: 1 })).body.data.total;
    const dash = (await api('founder').get('/dashboard/summary')).body.data.tiles.pipeline_by_stage;
    return { forecastDeals, forecastAmount, open, dashCount: dash.total_count, dashAmount: dash.total_amount };
  }
  function onOpenBoard(board: any, dealId: string) {
    return board.columns.some((c: any) => !c.stage.is_won && !c.stage.is_lost && c.deals.some((d: any) => d.id === dealId));
  }

  it('Won requires configured evidence and a value, and leaves the open pipeline', async () => {
    const { deal } = await convertedDeal('swedha'); // no amount
    const t0 = await openTotals();

    const noValue = await api('swedha').post(`/deals/${deal.id}/won`, { confirm: true, win_evidence: 'Signed agreement' });
    expectStatus(noValue, 422);
    assert.ok(noValue.body.errors.some((e: any) => e.field === 'final_value'));
    const noEvidence = await api('swedha').post(`/deals/${deal.id}/won`, { confirm: true, final_value: 200000 });
    expectStatus(noEvidence, 422);
    assert.ok(noEvidence.body.errors.some((e: any) => e.field === 'win_evidence'));
    const badEvidence = await api('swedha').post(`/deals/${deal.id}/won`, { confirm: true, final_value: 200000, win_evidence: 'Handshake' });
    expectStatus(badEvidence, 422);
    expectStatus(await api('swedha').post(`/deals/${deal.id}/won`, { final_value: 200000, win_evidence: 'Signed agreement' }), 422, 'confirmation required');
    assert.equal((await api('swedha').get(`/deals/${deal.id}`)).body.data.outcome, 'open');

    const won = await api('swedha').post(`/deals/${deal.id}/won`, { confirm: true, final_value: 200000, win_evidence: 'Signed agreement', win_evidence_ref: 'SA-001' });
    expectStatus(won, 200);
    assert.equal(won.body.data.outcome, 'won');
    assert.equal(won.body.data.final_value, 200000);
    assert.equal(won.body.data.win_evidence, 'Signed agreement');
    assert.ok(won.body.data.closed_at);

    const t1 = await openTotals();
    assert.equal(t1.forecastDeals, t0.forecastDeals - 1, 'removed from forecast');
    assert.equal(t1.open, t0.open - 1, 'removed from open deals');
    assert.equal(t1.dashCount, t0.dashCount - 1, 'removed from dashboard pipeline');
    const board = (await api('swedha').get('/deals/board')).body.data;
    assert.equal(onOpenBoard(board, deal.id), false, 'not in any open board column');
    await drain();
    assert.ok(await db.one('SELECT 1 FROM handoffs WHERE deal_id = ?', [deal.id]), 'AUTO-008 handoff created');
  });

  it('Lost requires a configured reason, and leaves the open pipeline totals', async () => {
    const { deal } = await convertedDeal('swedha', { amount: 120000 });
    const t0 = await openTotals();
    const noReason = await api('swedha').post(`/deals/${deal.id}/lost`, { confirm: true });
    expectStatus(noReason, 422);
    assert.ok(noReason.body.errors.some((e: any) => e.field === 'loss_reason'));
    expectStatus(await api('swedha').post(`/deals/${deal.id}/lost`, { confirm: true, loss_reason: 'Not a configured reason' }), 422);

    const lost = await api('swedha').post(`/deals/${deal.id}/lost`, { confirm: true, loss_reason: 'Price', loss_notes: 'Budget too low' });
    expectStatus(lost, 200);
    assert.equal(lost.body.data.outcome, 'lost');
    assert.equal(lost.body.data.loss_reason, 'Price');

    const t1 = await openTotals();
    assert.equal(t1.forecastDeals, t0.forecastDeals - 1);
    assert.equal(t1.forecastAmount, t0.forecastAmount - 120000, 'amount removed from forecast');
    assert.equal(t1.open, t0.open - 1);
    assert.equal(t1.dashCount, t0.dashCount - 1);
    assert.equal(t1.dashAmount, t0.dashAmount - 120000);
    assert.equal(onOpenBoard((await api('swedha').get('/deals/board')).body.data, deal.id), false);
    // Closed deals cannot be moved without reopening
    const d = (await api('swedha').get(`/deals/${deal.id}`)).body.data;
    expectStatus(await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: d.stages[1].id }), 400);
  });
});

// ================================================================== AT-009
describe('AT-009 Dashboard reconciliation', () => {
  it('tile values equal the totals of their drill-down lists for founder, manager and exec', async () => {
    // Some extra data so tiles are non-trivial: an overdue task and an unassigned lead
    const { lead } = await createLead('swedha');
    await db.query(`INSERT INTO tasks (id, subject, task_type, reference_type, reference_id, owner_id, due_at, priority) VALUES (gen_random_uuid(), 'Overdue follow-up', 'follow_up', 'lead', ?, ?, now() - interval '2 days', 'medium')`, [lead.id, uid.swedha]);
    await createLead('ops');

    for (const who of ['founder', 'manager', 'swedha', 'rahul'] as Who[]) {
      const s = await api(who).get('/dashboard/summary');
      expectStatus(s, 200, `dashboard ${who}`);
      const tiles = s.body.data.tiles;
      const checks: Array<[string, number, any]> = [
        ['new_leads', tiles.new_leads.value, tiles.new_leads.drill],
        ['total_leads', tiles.total_leads.value, tiles.total_leads.drill],
        ['assigned_leads', tiles.assigned_leads.value, tiles.assigned_leads.drill],
        ['unassigned_leads', tiles.unassigned_leads.value, tiles.unassigned_leads.drill],
        ['missing_next_action', tiles.missing_next_action.value, tiles.missing_next_action.drill],
        ['overdue_followups', tiles.overdue_followups.value, tiles.overdue_followups.drill],
        ['first_response.pending', tiles.first_response.pending, tiles.first_response.drill],
        ['activity_summary.tasks_completed', tiles.activity_summary.tasks_completed, tiles.activity_summary.drill],
        ['pipeline_by_stage', tiles.pipeline_by_stage.total_count, tiles.pipeline_by_stage.drill],
        ['won_deals', tiles.won_deals.count, tiles.won_deals.drill],
        ['expected_closures.overdue', tiles.expected_closures.overdue.count, tiles.expected_closures.overdue.drill],
      ];
      for (const row of tiles.pipeline_by_stage.rows) checks.push([`pipeline_by_stage.${row.stage_name}`, row.count, row.drill]);
      for (const m of tiles.expected_closures.months) checks.push([`expected_closures.${m.month}`, m.count, m.drill]);
      const card = tiles.team_scorecard ?? tiles.my_scorecard;
      for (const r of card.rows) checks.push([`scorecard.${r.full_name}.leads_assigned`, r.leads_assigned, r.drill]);

      let nonZero = 0;
      for (const [name, value, drill] of checks) {
        assert.ok(drill?.path, `${who} ${name} has a drill path`);
        const d = await api(who).get(drill.path, { ...drill.query, page_size: 1 });
        expectStatus(d, 200, `${who} drill ${name}`);
        assert.equal(d.body.data.total, value, `${who}: tile ${name} (${value}) must equal drill-down total (${d.body.data.total}) for ${drill.href}`);
        if (value > 0) nonZero++;
      }
      assert.ok(nonZero >= 3, `${who} dashboard has meaningful data (${nonZero} non-zero tiles)`);
      if (who === 'swedha' || who === 'rahul') {
        assert.equal(s.body.data.level, 'personal');
        assert.equal(tiles.unassigned_leads.value, 0);
      }
    }
  });
});

// ================================================================== AT-010
describe('AT-010 Role boundaries', () => {
  it("an exec cannot read or edit another rep's lead unless it is shared", async () => {
    const { lead, tag: t } = await createLead('swedha');
    expectStatus(await api('rahul').get(`/leads/${lead.id}`), [403, 404]);
    expectStatus(await api('rahul').patch(`/leads/${lead.id}`, { version: lead.version, priority: 'urgent' }), [403, 404]);
    expectStatus(await api('rahul').get(`/leads/${lead.id}/timeline`), [403, 404]);
    expectStatus(await api('rahul').post(`/leads/${lead.id}/status`, { status: 'connected' }), [403, 404]);
    assert.equal((await api('rahul').get('/leads', { q: t })).body.data.total, 0, 'not listed');
    assert.equal((await db.one<any>('SELECT priority FROM leads WHERE id = ?', [lead.id])).priority, 'medium', 'unchanged');
    // Duplicate check must not leak details of an invisible record
    const dup = await api('rahul').get('/leads/duplicates', { email: lead.email });
    expectStatus(dup, 200);
    const m = dup.body.data.find((x: any) => x.type === 'lead');
    assert.ok(m && m.restricted === true && m.id === null && !m.email, 'match reported as restricted');

    // Rahul cannot share someone else's lead to himself
    expectStatus(await api('rahul').post(`/leads/${lead.id}/share`, { user_ids: [uid.rahul] }), [403, 404]);

    const share = await api('swedha').post(`/leads/${lead.id}/share`, { user_ids: [uid.rahul] });
    expectStatus(share, 200);
    const got = await api('rahul').get(`/leads/${lead.id}`);
    expectStatus(got, 200, 'shared lead visible');
    assert.ok(got.body.data.shared_with.some((s: any) => s.user_id === uid.rahul));
    expectStatus(await api('rahul').patch(`/leads/${lead.id}`, { version: got.body.data.version, priority: 'high' }), 200);

    // Unshare removes access again
    expectStatus(await api('swedha').post(`/leads/${lead.id}/share`, { user_ids: [uid.rahul], mode: 'remove' }), 200);
    expectStatus(await api('rahul').get(`/leads/${lead.id}`), [403, 404]);
  });

  it('an exec cannot export team-wide CSV; a manager export is limited to team scope', async () => {
    // sales_exec has no data.export permission: CSV export is refused outright.
    expectStatus(await api('swedha').get('/exports/leads.csv'), 403);
    expectStatus(await api('swedha').get('/exports/deals.csv'), 403);

    const res = await api('manager').get('/exports/leads.csv');
    expectStatus(res, 200);
    assert.match(String(res.headers['content-type']), /text\/csv/);
    const rows = parseCsv(res.text).filter((r) => r.length > 1);
    const total = (await api('manager').get('/leads', { page_size: 1 })).body.data.total;
    assert.equal(rows.length - 1, total, 'manager export rows = manager-visible leads');
    const ownerCol = rows[0].indexOf('owner_name');
    assert.ok(rows.slice(1).every((r) => ['Swedha', 'Rahul', 'Sales Manager', ''].includes(r[ownerCol])), 'only team or unassigned leads exported');
    assert.ok(await db.one(`SELECT 1 FROM audit_logs WHERE action = 'export' AND actor_id = ?`, [uid.manager]), 'export audited');
  });

  it('an exec cannot see another rep’s deal', async () => {
    const { deal } = await convertedDeal('rahul');
    expectStatus(await api('swedha').get(`/deals/${deal.id}`), [403, 404]);
    expectStatus(await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: deal.stage_id }), [403, 404]);
  });
});

// ================================================================== AT-011
describe('AT-011 Automation retry', () => {
  it('a transient action failure retries without duplicate notifications or tasks; re-processing is a no-op', async () => {
    await drain(); // settle events from earlier tests so the injected failure hits this lead's rule
    const acts = app.get(ActivitiesService);
    const original = acts.createTask;
    let injected = 0;
    (acts as any).createTask = async function (user: any, input: any, opts: any = {}) {
      if (opts?.source === 'automation' && injected === 0) {
        injected++;
        throw new Error('Simulated transient failure');
      }
      return original.call(acts, user, input, opts);
    };
    let lead: any;
    try {
      lead = (await createLead('ops')).lead; // unassigned -> AUTO-001: assign, notify, create task
      await drain();
    } finally {
      (acts as any).createTask = original;
    }
    assert.equal(injected, 1, 'failure was injected');

    const run = await db.one<any>(
      `SELECT r.* FROM automation_runs r JOIN automation_rules ru ON ru.id = r.rule_id WHERE ru.key = 'AUTO-001' AND r.entity_id = ?`,
      [lead.id],
    );
    assert.ok(run, 'AUTO-001 run recorded');
    assert.equal(run.status, 'failed');
    assert.match(run.error, /Simulated transient failure/);
    const owner = (await db.one<any>('SELECT owner_id FROM leads WHERE id = ?', [lead.id])).owner_id;
    assert.ok(owner, 'assignment (before the failing action) happened');

    const counts = async () => ({
      notifications: await count(`SELECT 1 FROM notifications WHERE entity_id = ? AND type = 'automation:AUTO-001'`, [lead.id]),
      tasks: await count(`SELECT 1 FROM tasks WHERE reference_type = 'lead' AND reference_id = ?`, [lead.id]),
      assignments: await count(`SELECT 1 FROM lead_assignment_history WHERE lead_id = ?`, [lead.id]),
      runs: await count(`SELECT 1 FROM automation_runs WHERE entity_id = ?`, [lead.id]),
    });
    const c0 = await counts();
    assert.equal(c0.notifications, 1);
    assert.equal(c0.tasks, 0);
    assert.equal(c0.assignments, 1);

    const retryJob = await db.one<any>(`SELECT * FROM jobs WHERE name = 'automation.retry' AND payload->>'run_id' = ?`, [run.id]);
    assert.ok(retryJob, 'retry job scheduled');
    assert.equal(retryJob.status, 'queued');
    assert.ok(new Date(retryJob.run_at).getTime() > Date.now(), 'retry uses backoff');

    // Make the backoff elapse, then let the worker run the retry
    await db.query('UPDATE jobs SET run_at = now() WHERE id = ?', [retryJob.id]);
    await drain();
    const run2 = await db.one<any>('SELECT * FROM automation_runs WHERE id = ?', [run.id]);
    assert.equal(run2.status, 'success');
    assert.equal(run2.attempt, 2);
    const c1 = await counts();
    assert.equal(c1.notifications, 1, 'no duplicate notification on retry');
    assert.equal(c1.tasks, 1, 'task created exactly once');
    assert.equal(c1.assignments, 1, 'no second assignment');

    // Re-process the very same outbox event: rule idempotency key prevents a second run
    await db.query(`UPDATE outbox_events SET status = 'pending' WHERE id = ?`, [run.event_id]);
    await drain();
    assert.deepEqual(await counts(), c1, 're-processing the event creates nothing new');

    // Manual replay of a successful run: actions are idempotent
    expectStatus(await api('admin').post(`/automations/runs/${run.id}/replay`), 200);
    const c2 = await counts();
    assert.equal(c2.notifications, 1);
    assert.equal(c2.tasks, 1);
  });

  it('a failing-once job is retried with backoff and its idempotency key prevents duplicates', async () => {
    const jobs = app.get(JobsService);
    const notifications = app.get(NotificationsService);
    let calls = 0;
    const k = tag();
    jobs.register('test.flaky', async (p) => {
      calls++;
      if (calls === 1) throw new Error('transient outage');
      await notifications.notify({ recipient_id: uid.manager!, type: 'test', title: 'Flaky job done', idempotency_key: `flaky:${p.k}` });
    });
    const id = await jobs.enqueue('test.flaky', { k }, { idempotencyKey: `flaky:${k}`, maxAttempts: 3 });
    assert.ok(id);
    assert.equal(await jobs.enqueue('test.flaky', { k }, { idempotencyKey: `flaky:${k}` }), null, 'duplicate enqueue ignored');

    await jobs.tick();
    let job = await db.one<any>('SELECT * FROM jobs WHERE id = ?', [id]);
    assert.equal(job.status, 'queued');
    assert.equal(job.attempts, 1);
    assert.match(job.last_error, /transient outage/);
    assert.ok(new Date(job.run_at).getTime() > Date.now());

    await db.query('UPDATE jobs SET run_at = now() WHERE id = ?', [id]);
    await jobs.tick();
    job = await db.one<any>('SELECT * FROM jobs WHERE id = ?', [id]);
    assert.equal(job.status, 'done');
    assert.equal(calls, 2);
    // Replaying the done job re-runs the handler but the notification is not duplicated
    await jobs.replay(id);
    await jobs.tick();
    assert.equal(calls, 3);
    assert.equal(await count(`SELECT 1 FROM notifications WHERE idempotency_key = ?`, [`flaky:${k}`]), 1);
  });
});

// ================================================================== AT-012
describe('AT-012 External revenue connector', () => {
  it('without a connector, revenue figures are labelled manual/unverified', async () => {
    const s = (await api('founder').get('/dashboard/summary')).body.data.tiles.revenue;
    assert.ok(s, 'founder sees revenue tile');
    assert.equal(s.connector, null);
    assert.match(s.note, /unverified/i);
  });

  it('sandbox sync records source links and sync timestamps, marked unverified; reconciliation totals returned', async () => {
    const { deal } = await convertedDeal('swedha', { amount: 400000 });
    expectStatus(await api('swedha').post(`/deals/${deal.id}/won`, { confirm: true, win_evidence: 'Purchase order' }), 200);

    const conn = await api('admin').post('/integrations', { kind: 'accounting', provider: 'sandbox', name: 'Sandbox Books' });
    expectStatus(conn, 201);
    const q = await api('finance').post(`/integrations/${conn.body.data.id}/reconcile-revenue`);
    expectStatus(q, 202);
    assert.equal(q.body.data.queued, true);
    await drain();

    const refs = await db.query<any>('SELECT * FROM external_revenue_references WHERE deal_id = ? ORDER BY doc_type', [deal.id]);
    assert.equal(refs.length, 2, 'invoice + payment synced');
    for (const r of refs) {
      assert.equal(r.verification_status, 'unverified', 'sandbox data is never presented as verified');
      assert.equal(r.external_system, 'sandbox');
      assert.equal(r.connection_id, conn.body.data.id, 'source link to the connector');
      assert.ok(r.external_record_id);
      assert.ok(r.last_synced_at, 'sync timestamp');
    }
    const conns = (await api('finance').get('/revenue/connections')).body.data;
    assert.ok(conns.find((c: any) => c.id === conn.body.data.id).last_sync_at, 'connector last_sync_at recorded');

    // Second sync does not duplicate
    await db.query('UPDATE jobs SET idempotency_key = NULL WHERE name = ?', ['revenue.reconcile']);
    expectStatus(await api('finance').post(`/integrations/${conn.body.data.id}/reconcile-revenue`), 202);
    await drain();
    assert.equal(await count('SELECT 1 FROM external_revenue_references WHERE deal_id = ?', [deal.id]), 2, 'idempotent sync');

    // Manual reference from finance (no connector for this document)
    const manual = await api('finance').post('/revenue/references', { deal_id: deal.id, doc_type: 'payment', external_record_id: `MAN-${tag()}`, amount: 50000, doc_date: isoDay(0) });
    expectStatus(manual, 201);
    assert.equal(manual.body.data.verification_status, 'manual');
    expectStatus(await api('swedha').post('/revenue/references', { deal_id: deal.id, doc_type: 'payment', external_record_id: 'X', amount: 1, doc_date: isoDay(0) }), 403);

    const rec = await api('finance').get('/reports/revenue-reconciliation', { from: isoDay(-40), to: isoDay(1) });
    expectStatus(rec, 200);
    const row = rec.body.data.rows.find((r: any) => r.id === deal.id);
    assert.ok(row, 'won deal in reconciliation report');
    assert.equal(row.booked, 400000);
    assert.equal(row.invoiced, 400000);
    assert.equal(row.collected, 200000 + 50000);
    assert.equal(row.to_invoice, 0);
    assert.equal(row.outstanding, 400000 - 250000);
    assert.equal(row.verification, 'contains_manual_or_unverified');
    assert.ok(row.last_synced_at);

    // Dashboard revenue tile: connector named, unverified sandbox amounts reported separately (never as verified)
    const rev = (await api('founder').get('/dashboard/summary', { from: isoDay(-40), to: isoDay(1) })).body.data.tiles.revenue;
    assert.equal(rev.connector.name, 'Sandbox Books');
    assert.ok(rev.connector.last_sync_at);
    assert.ok(rev.invoiced_unverified >= 400000, 'sandbox invoices shown as unverified');
    assert.ok(rev.collected_unverified >= 200000, 'sandbox payments shown as unverified');
    assert.ok(rev.collected_manual >= 50000);
    const verifiedInvoices = await db.one<any>(`SELECT COALESCE(sum(amount),0) AS v FROM external_revenue_references WHERE verification_status = 'verified' AND doc_type = 'invoice'`);
    assert.equal(rev.invoiced_verified, verifiedInvoices.v);
  });
});

// ================================================================== AT-013
describe('AT-013 AI guardrail', () => {
  let aiBefore: any;
  before(async () => {
    const s = await api('admin').get('/config/settings');
    expectStatus(s, 200);
    aiBefore = s.body.data.ai;
    assert.equal(aiBefore.enabled, false, 'AI is off by default');
  });
  after(async () => {
    if (aiBefore) await api('admin').put('/config/settings/ai', { value: aiBefore });
  });

  it('is disabled until an admin enables it', async () => {
    const { lead } = await createLead('swedha');
    const res = await api('swedha').post(`/ai/leads/${lead.id}/summary`);
    expectStatus(res, 403);
    assert.equal(res.body.code, 'ai_disabled');
    const en = await api('admin').put('/config/settings/ai', { value: { ...aiBefore, enabled: true } });
    expectStatus(en, 200);
    assert.equal(en.body.data.enabled, true);
    assert.equal(en.body.data.provider, 'mock');
  });

  it("denies an exec AI access to another rep's lead", async () => {
    const { lead } = await createLead('rahul', { message: 'Need a chatbot' });
    for (const [p, body] of [
      [`/ai/leads/${lead.id}/summary`, {}],
      [`/ai/leads/${lead.id}/qualification`, {}],
      ['/ai/next-best-action', { reference_type: 'lead', reference_id: lead.id }],
      ['/ai/meeting-prep', { reference_type: 'lead', reference_id: lead.id }],
      ['/ai/draft-message', { reference_type: 'lead', reference_id: lead.id, channel: 'email', purpose: 'Follow up' }],
      ['/ai/call-extraction', { reference_type: 'lead', reference_id: lead.id, transcript: 'The problem is manual invoicing. Please send the proposal.' }],
    ] as Array<[string, any]>) {
      expectStatus(await api('swedha').post(p, body), [403, 404], `swedha ${p}`);
    }
    expectStatus(await api('swedha').get(`/ai/leads/${lead.id}/score`), [403, 404]);
    assert.equal(await count(`SELECT 1 FROM ai_approvals WHERE args->>'lead_id' = ? OR args->>'reference_id' = ?`, [lead.id, lead.id]), 0, 'no proposals leaked');
    // The owner can use it
    const own = await api('rahul').post(`/ai/leads/${lead.id}/summary`);
    expectStatus(own, 200);
    assert.ok(own.body.data.output.includes(lead.full_name));
  });

  it('AI-proposed changes are pending until approved, then applied', async () => {
    const message = 'We want to automate our purchase order intake';
    const { lead } = await createLead('swedha', { message, service_category_id: serviceId() });
    const qa = await api('swedha').post(`/ai/leads/${lead.id}/qualification`);
    expectStatus(qa, 200);
    const prop = qa.body.data.proposals.find((p: any) => p.tool === 'propose_lead_update');
    assert.ok(prop, 'lead update proposed');
    const row = await db.one<any>('SELECT * FROM ai_approvals WHERE id = ?', [prop.approval_id]);
    assert.equal(row.status, 'pending');
    assert.equal(row.requested_by, uid.swedha);
    let l = (await api('swedha').get(`/leads/${lead.id}`)).body.data;
    assert.ok(!l.qualification?.problem, 'record unchanged before approval');

    const nba = await api('swedha').post('/ai/next-best-action', { reference_type: 'lead', reference_id: lead.id });
    expectStatus(nba, 200);
    const taskProp = nba.body.data.proposals.find((p: any) => p.tool === 'propose_task');
    assert.ok(taskProp, 'task proposed');
    assert.equal(await count(`SELECT 1 FROM tasks WHERE reference_id = ?`, [lead.id]), 0, 'no task before approval');

    const ok = await api('swedha').post(`/ai/approvals/${prop.approval_id}/decision`, { decision: 'approve' });
    expectStatus(ok, 200);
    assert.equal(ok.body.data.status, 'executed');
    assert.equal(ok.body.data.decided_by, uid.swedha);
    l = (await api('swedha').get(`/leads/${lead.id}`)).body.data;
    assert.equal(l.qualification.problem, message, 'change applied after approval');
    // Cannot be approved twice
    expectStatus(await api('swedha').post(`/ai/approvals/${prop.approval_id}/decision`, { decision: 'approve' }), 409);

    const ok2 = await api('swedha').post(`/ai/approvals/${taskProp.approval_id}/decision`, { decision: 'approve' });
    expectStatus(ok2, 200);
    assert.equal(ok2.body.data.status, 'executed');
    assert.equal(await count(`SELECT 1 FROM tasks WHERE reference_id = ? AND source = 'ai'`, [lead.id]), 1, 'task created after approval');

    // Rejected proposals change nothing
    const nba2 = await api('swedha').post('/ai/next-best-action', { reference_type: 'lead', reference_id: (await createLead('swedha')).lead.id });
    const p2 = nba2.body.data.proposals[0];
    const rej = await api('swedha').post(`/ai/approvals/${p2.approval_id}/decision`, { decision: 'reject', note: 'Not now' });
    expectStatus(rej, 200);
    assert.equal(rej.body.data.status, 'rejected');
    assert.equal(await count(`SELECT 1 FROM tasks WHERE reference_id = ?`, [p2.args.reference_id]), 0);

    // Another exec cannot approve swedha's proposal
    const nba3 = await api('swedha').post('/ai/next-best-action', { reference_type: 'lead', reference_id: (await createLead('swedha')).lead.id });
    expectStatus(await api('rahul').post(`/ai/approvals/${nba3.body.data.proposals[0].approval_id}/decision`, { decision: 'approve' }), 403);
  });

  it('an exec cannot approve (or create) an automation-rule proposal', async () => {
    expectStatus(await api('swedha').post('/ai/automation-agent', { goal: 'Notify me about every new lead' }), 403);
    const admin = await loadAuthUser(db, uid.admin!);
    const res = await app.get(AiToolbox).execute(
      admin!,
      ['propose_automation_rule'],
      'propose_automation_rule',
      {
        name: 'Notify owner on new lead',
        trigger_event: 'lead.created',
        conditions: [],
        actions: [{ type: 'notify', to: 'owner', title: 'New lead {{lead.full_name}}' }],
        rationale: 'Test proposal',
      },
      { feature: 'automation_agent', proposals: [] },
    );
    const approvalId = res.approval_id;
    const rulesBefore = await count('SELECT 1 FROM automation_rules');
    expectStatus(await api('swedha').post(`/ai/approvals/${approvalId}/decision`, { decision: 'approve' }), 403);
    expectStatus(await api('manager').post(`/ai/approvals/${approvalId}/decision`, { decision: 'approve' }), 403, 'needs automation.manage too');
    assert.equal((await db.one<any>('SELECT status FROM ai_approvals WHERE id = ?', [approvalId])).status, 'pending');
    assert.equal(await count('SELECT 1 FROM automation_rules'), rulesBefore);
    const list = (await api('swedha').get('/ai/approvals')).body.data;
    assert.ok(!list.some((a: any) => a.id === approvalId), "exec does not see others' proposals");

    const ok = await api('admin').post(`/ai/approvals/${approvalId}/decision`, { decision: 'approve' });
    expectStatus(ok, 200);
    assert.equal(ok.body.data.status, 'executed');
    const rule = await db.one<any>('SELECT * FROM automation_rules WHERE id = ?', [ok.body.data.result.rule_id]);
    assert.equal(rule.enabled, false, 'AI-proposed rules are created disabled');
  });
});

// ================================================================== AT-014
// Mobile use: responsive layout / viewport behaviour is a frontend concern and is verified manually on
// devices. Here we check the backend APIs a mobile exec relies on work with an exec token.
describe('AT-014 Mobile-critical APIs for an exec', () => {
  it('search leads by q, log a call with next action, move a deal stage', async () => {
    const { lead, tag: t, body } = await createLead('swedha');
    const byName = await api('swedha').get('/leads', { q: t });
    expectStatus(byName, 200);
    assert.equal(byName.body.data.total, 1);
    const digits = body.phone.replace(/\D/g, '').slice(-6);
    const byPhone = await api('swedha').get('/leads', { q: digits });
    assert.ok(byPhone.body.data.items.some((l: any) => l.id === lead.id), 'phone search');
    const byCompany = await api('swedha').get('/leads', { q: body.company_name.toLowerCase() });
    assert.ok(byCompany.body.data.items.some((l: any) => l.id === lead.id), 'company search (case-insensitive)');

    const due = new Date(Date.now() + 2 * 86400000).toISOString();
    const call = await api('swedha').post('/activities', {
      activity_type: 'call', reference_type: 'lead', reference_id: lead.id, outcome: 'Connected', duration_seconds: 240,
      next_action: { subject: 'Share proposal outline', due_at: due },
    });
    expectStatus(call, 201);
    assert.equal(call.body.data.activity.is_sales_activity, true);
    assert.equal(call.body.data.next_task.subject, 'Share proposal outline');
    const l = (await api('swedha').get(`/leads/${lead.id}`)).body.data;
    assert.ok(l.first_response_at);
    assert.equal(l.next_action, 'Share proposal outline');
    assert.equal(new Date(l.next_action_at).toISOString(), due);
    assert.equal(l.lifecycle_status, 'attempting_contact');

    const { deal } = await convertedDeal('swedha');
    const d = (await api('swedha').get(`/deals/${deal.id}`)).body.data;
    expectStatus(await api('swedha').post('/activities', { activity_type: 'meeting', reference_type: 'deal', reference_id: deal.id, outcome: 'Meeting Held' }), 201);
    const target = d.stages.find((s: any) => s.slug === 'discovery_completed');
    const mv = await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: target.id, version: d.version });
    expectStatus(mv, 200);
    assert.equal(mv.body.data.stage_id, target.id);
    // Stale version (another device edited the deal) is rejected rather than silently overwritten
    const next = d.stages.find((s: any) => s.slug === 'scope_design');
    expectStatus(await api('swedha').patch(`/deals/${deal.id}/stage`, { stage_id: next.id, version: d.version }), 409);
    // Exec's personal task list
    const my = await api('swedha').get('/tasks', { view: 'my', page_size: 200 });
    expectStatus(my, 200);
    assert.ok(my.body.data.items.some((x: any) => x.id === call.body.data.next_task.id));
  });
});
