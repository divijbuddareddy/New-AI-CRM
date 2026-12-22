import * as bcrypt from 'bcryptjs';
import { Db } from './db';
import { ROLE_DEFS } from '../common/permissions';
import { normalizeEmail, normalizeOrg, normalizePhone, randomToken, uuid, slugify } from '../common/util';
import { SETTING_DEFAULTS } from '../core/settings.service';

/** Default automation rules from PRD section 10. Admins can edit, disable, dry-run and replay them. */
export const DEFAULT_RULES = [
  {
    key: 'AUTO-001',
    name: 'Auto-assign new unowned lead',
    description: 'Lead created with no owner: assign using the active assignment rule, notify the owner and create a first-contact task.',
    trigger_event: 'lead.created',
    conditions: [{ field: 'lead.owner_id', op: 'is_empty' }],
    actions: [
      { type: 'assign_lead', reason: 'Auto-assignment (AUTO-001)' },
      { type: 'notify', to: 'owner', title: 'New lead assigned: {{lead.full_name}}', body: '{{lead.company_name}} - respond within SLA.' },
      { type: 'create_task', subject: 'First contact: {{lead.full_name}}', task_type: 'call', due_in_sla_minutes: true, owner: 'owner', priority: 'high' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-001B',
    name: 'First-contact task for pre-assigned lead',
    description: 'Lead created with an owner already set: notify the owner and create a first-contact task.',
    trigger_event: 'lead.created',
    conditions: [{ field: 'lead.owner_id', op: 'not_empty' }],
    actions: [
      { type: 'notify', to: 'owner', title: 'New lead: {{lead.full_name}}', body: '{{lead.company_name}} - respond within SLA.' },
      { type: 'create_task', subject: 'First contact: {{lead.full_name}}', task_type: 'call', due_in_sla_minutes: true, owner: 'owner', priority: 'high' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-002',
    name: 'Start first-response SLA clock for digital sources',
    description: 'Lead from Website / Meta / WhatsApp: set source channel metadata and start the first-response SLA clock.',
    trigger_event: 'lead.created',
    conditions: [{ field: 'lead.source_slug', op: 'in', value: ['website', 'meta', 'whatsapp'] }],
    actions: [{ type: 'set_sla_clock' }, { type: 'update_field', field: 'lead.channel', value: '{{lead.source_slug}}', only_if_empty: true }],
    release: 'P1',
  },
  {
    key: 'AUTO-003',
    name: 'Unassigned lead alert',
    description: 'Lead still has no owner 5 minutes after capture: notify Sales Managers (lead stays in the unassigned queue).',
    trigger_event: 'schedule.scan',
    selector: { name: 'unassigned_leads', params: { older_than_minutes: 5 }, dedupe: 'once' },
    conditions: [],
    actions: [{ type: 'notify', to: 'managers', title: 'Unassigned lead: {{lead.full_name}}', body: 'Captured {{lead.age_minutes}} minutes ago and still unassigned.' }],
    release: 'P1',
  },
  {
    key: 'AUTO-004',
    name: 'First-response SLA breach',
    description: 'No human response within the first-response SLA: remind the owner (and the managers if the lead is unassigned).',
    trigger_event: 'schedule.scan',
    selector: { name: 'uncontacted_leads', params: { min_overdue_minutes: 0 }, dedupe: 'once' },
    conditions: [],
    actions: [
      { type: 'notify', to: 'owner_or_managers', title: 'SLA breached: {{lead.full_name}}', body: 'No first response yet. Please contact the lead now.' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-004B',
    name: 'First-response SLA escalation',
    description: 'Still no human response after the escalation threshold (business minutes past SLA): escalate to the Sales Manager.',
    trigger_event: 'schedule.scan',
    selector: { name: 'uncontacted_leads', params: { min_overdue_setting: 'escalate_after_minutes' }, dedupe: 'once' },
    conditions: [],
    actions: [
      { type: 'notify', to: 'managers', title: 'Escalation: {{lead.full_name}} not contacted', body: 'Owner: {{lead.owner_name}}. SLA breached by {{lead.sla_overdue_minutes}} business minutes.' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-005',
    name: 'Task due / overdue reminder',
    description: 'Open task due today or overdue: in-app reminder once per day (also summarised in the daily digest).',
    trigger_event: 'schedule.scan',
    selector: { name: 'tasks_due', params: {}, dedupe: 'daily' },
    conditions: [],
    actions: [{ type: 'notify', to: 'task_owner', title: '{{task.due_label}}: {{task.subject}}', body: 'Due {{task.due_at_local}}' }],
    release: 'P1',
  },
  {
    key: 'AUTO-006',
    name: 'Qualified lead - prompt deal creation',
    description: 'Lead moved to Qualified with required qualification fields complete: prompt the owner to convert to a Deal, preserving lead context.',
    trigger_event: 'lead.status_changed',
    conditions: [
      { field: 'event.to', op: 'eq', value: 'qualified' },
      { field: 'lead.qualification_complete', op: 'eq', value: true },
    ],
    actions: [
      { type: 'create_task', subject: 'Convert to deal: {{lead.full_name}}', task_type: 'review', due_in_minutes: 1440, owner: 'owner' },
      { type: 'notify', to: 'owner', title: '{{lead.full_name}} is qualified', body: 'Create the deal to continue in the pipeline.' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-007',
    name: 'Proposal follow-up',
    description: 'Proposal sent with no response after the configured number of days: create a follow-up task. No outbound message is sent automatically.',
    trigger_event: 'schedule.scan',
    selector: { name: 'proposals_no_response', params: {}, dedupe: 'once' },
    conditions: [],
    actions: [
      { type: 'create_task', subject: 'Follow up proposal: {{proposal.title}}', task_type: 'follow_up', due_in_minutes: 240, owner: 'deal_owner', reference: 'deal' },
      { type: 'notify', to: 'deal_owner', title: 'Proposal follow-up due', body: '{{proposal.title}} sent {{proposal.days_since_sent}} days ago with no response.' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-008',
    name: 'Won deal handoff',
    description: 'Deal won with win criteria satisfied: create the internal delivery handoff record and notify the delivery connector if configured.',
    trigger_event: 'deal.won',
    conditions: [],
    actions: [
      { type: 'create_handoff' },
      { type: 'notify', to: 'founders', title: 'Deal won: {{deal.title}}', body: 'Value {{deal.currency}} {{deal.final_value}} by {{deal.owner_name}}.' },
      { type: 'call_integration', kind: 'delivery' },
    ],
    release: 'P2',
  },
  {
    key: 'AUTO-009',
    name: 'Loss reason required',
    description: 'Block closing a deal as Lost until a loss reason is selected (synchronous validation).',
    trigger_event: 'validate.deal_lost',
    conditions: [],
    actions: [{ type: 'validate_required', field: 'loss_reason', message: 'Select a loss reason before closing the deal as Lost.' }],
    release: 'P1',
  },
  {
    key: 'AUTO-010',
    name: 'Overdue close date',
    description: 'Open deal past its expected close date: notify owner and manager and require a revised close date or reason.',
    trigger_event: 'schedule.scan',
    selector: { name: 'deals_close_overdue', params: {}, dedupe: 'weekly' },
    conditions: [],
    actions: [
      { type: 'create_task', subject: 'Revise close date: {{deal.title}}', task_type: 'review', due_in_minutes: 1440, owner: 'deal_owner', reference: 'deal' },
      { type: 'notify', to: 'deal_owner', title: 'Close date passed: {{deal.title}}', body: 'Expected close {{deal.expected_close_at}}. Update the date or record a reason.' },
      { type: 'notify', to: 'managers_of_deal_owner', title: 'Overdue close date: {{deal.title}}', body: 'Owner {{deal.owner_name}}' },
    ],
    release: 'P1',
  },
  {
    key: 'AUTO-011',
    name: 'Daily team / founder digest',
    description: 'Every working day: send a digest of new, unassigned, overdue, pipeline and wins to founders and managers.',
    trigger_event: 'schedule.daily',
    conditions: [],
    actions: [{ type: 'digest', to: ['founders', 'managers'] }],
    release: 'P2',
  },
  {
    key: 'AUTO-012',
    name: 'Publish events to AI orchestration',
    description: 'When AI features are enabled, publish a minimal event (ids only) to the AI orchestration service.',
    trigger_event: '*',
    conditions: [{ field: 'settings.ai.enabled', op: 'eq', value: true }],
    actions: [{ type: 'publish_ai_event' }],
    release: 'P3',
    enabled: false,
  },
  {
    key: 'AUTO-013',
    name: 'Nurture review due',
    description: 'Nurture lead reached its review date: create a review task for the owner.',
    trigger_event: 'schedule.scan',
    selector: { name: 'nurture_review_due', params: {}, dedupe: 'once' },
    conditions: [],
    actions: [{ type: 'create_task', subject: 'Nurture review: {{lead.full_name}}', task_type: 'review', due_in_minutes: 60, owner: 'owner' }],
    release: 'P1',
  },
];

const STAGES = [
  { slug: 'discovery_scheduled', name: 'Discovery Scheduled', probability: 10, req: [] },
  { slug: 'discovery_completed', name: 'Discovery Completed', probability: 20, req: ['meeting_logged'] },
  { slug: 'scope_design', name: 'Solution / Scope Design', probability: 30, req: ['needs_summary'] },
  { slug: 'proposal_preparation', name: 'Proposal in Preparation', probability: 40, req: ['scope_summary', 'amount'] },
  { slug: 'proposal_sent', name: 'Proposal Sent', probability: 55, req: ['proposal_sent', 'amount', 'expected_close_at'] },
  { slug: 'negotiation', name: 'Negotiation / Follow-up', probability: 70, req: ['proposal_sent'] },
  { slug: 'verbal_commitment', name: 'Verbal Commitment', probability: 90, req: ['amount', 'expected_close_at', 'decision_process'] },
  { slug: 'won', name: 'Won', probability: 100, req: [], won: true },
  { slug: 'lost', name: 'Lost', probability: 0, req: [], lost: true },
];

const SERVICES = ['AI Automation', 'Software Development', 'Mobile App Development', 'Consulting', 'Workshops', 'Staff Augmentation'];
const SOURCES = [
  ['website', 'Website', 'organic'],
  ['whatsapp', 'WhatsApp', 'messaging'],
  ['meta', 'Meta / Facebook', 'paid_social'],
  ['linkedin', 'LinkedIn', 'social'],
  ['google', 'Google', 'paid_search'],
  ['referral', 'Referral / BNI', 'referral'],
  ['outbound', 'Outbound', 'outbound'],
  ['event', 'Event', 'event'],
  ['manual', 'Manual entry', 'manual'],
  ['partner', 'Partner', 'partner'],
  ['import', 'Import', 'import'],
  ['other', 'Other', 'other'],
];
const LOOKUPS: Record<string, string[]> = {
  disqualification_reason: ['Not a fit', 'Invalid contact details', 'Duplicate', 'Spam', 'Not interested', 'No budget', 'Student / job seeker', 'Competitor'],
  nurture_reason: ['Timing - future project', 'Budget next quarter', 'Exploring options', 'Awaiting internal approval'],
  loss_reason: ['Price', 'Chose competitor', 'No decision / stalled', 'Scope mismatch', 'Timing', 'Budget cut', 'Went in-house', 'Unresponsive'],
  task_outcome: ['Connected', 'No Answer', 'Busy', 'Wrong Number', 'Rescheduled', 'Meeting Held', 'Left Voicemail', 'Email Sent', 'Completed'],
  win_evidence: ['Signed agreement', 'Purchase order', 'Approved proposal + advance payment', 'Manager-approved criteria'],
};

export async function seedBase(db: Db, log = console.log) {
  const hasRoles = await db.one<{ c: number }>('SELECT count(*)::int AS c FROM roles');
  if (hasRoles && hasRoles.c > 0) {
    // Keep role permissions in sync with code on every start (roles are code-defined).
    await syncRoles(db);
    return false;
  }
  await db.tx(async () => {
    await syncRoles(db);
    for (const [k, v] of Object.entries(SETTING_DEFAULTS)) {
      await db.query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING', [k, JSON.stringify(v)]);
    }
    const pipelineId = uuid();
    await db.query('INSERT INTO pipelines (id, name, is_default) VALUES (?, ?, TRUE)', [pipelineId, 'Sales Pipeline']);
    let sort = 1;
    for (const s of STAGES) {
      await db.query(
        `INSERT INTO deal_stages (id, pipeline_id, slug, name, sort, probability, is_won, is_lost, entry_requirements)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [uuid(), pipelineId, s.slug, s.name, sort++, s.probability, !!(s as any).won, !!(s as any).lost, JSON.stringify(s.req)],
      );
    }
    sort = 1;
    for (const name of SERVICES) {
      await db.query(
        `INSERT INTO service_categories (id, slug, name, default_pipeline_id, qualification_schema, reporting_group, sort) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuid(),
          slugify(name),
          name,
          pipelineId,
          JSON.stringify([
            { key: 'problem', label: 'Problem / business objective', required: true },
            { key: 'urgency', label: 'Urgency', required: false },
            { key: 'budget_range', label: 'Budget range', required: false },
            { key: 'decision_maker', label: 'Decision-maker status', required: false },
            { key: 'timeline', label: 'Expected purchase timeline', required: true },
          ]),
          name,
          sort++,
        ],
      );
    }
    sort = 1;
    for (const [slug, name, medium] of SOURCES) {
      await db.query('INSERT INTO lead_sources (id, slug, name, medium, sort) VALUES (?, ?, ?, ?, ?)', [uuid(), slug, name, medium, sort++]);
    }
    for (const [kind, values] of Object.entries(LOOKUPS)) {
      let i = 1;
      for (const v of values) {
        await db.query('INSERT INTO lookup_values (id, kind, slug, name, sort) VALUES (?, ?, ?, ?, ?)', [uuid(), kind, slugify(v), v, i++]);
      }
    }
    for (const r of DEFAULT_RULES) {
      const id = uuid();
      await db.query(
        `INSERT INTO automation_rules (id, key, name, description, trigger_event, selector, conditions, actions, enabled, release)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          r.key,
          r.name,
          r.description,
          r.trigger_event,
          (r as any).selector ? JSON.stringify((r as any).selector) : null,
          JSON.stringify(r.conditions),
          JSON.stringify(r.actions),
          (r as any).enabled ?? true,
          r.release,
        ],
      );
      await db.query('INSERT INTO automation_versions (id, rule_id, version, snapshot) VALUES (?, ?, 1, ?)', [uuid(), id, JSON.stringify(r)]);
    }
    await db.query(
      `INSERT INTO message_templates (id, channel, name, subject, body, approved) VALUES
       (?, 'email', 'Intro follow-up', 'Following up on your enquiry', ?, TRUE),
       (?, 'whatsapp', 'Enquiry acknowledgement', NULL, ?, TRUE)`,
      [
        uuid(),
        'Hi {{name}},\n\nThank you for contacting AI Automation Labs about {{service}}. Could we schedule a 20-minute discovery call this week?\n\nRegards,\n{{owner}}',
        uuid(),
        'Hi {{name}}, thanks for reaching out to AI Automation Labs. {{owner}} will contact you shortly.',
      ],
    );
  });
  log('[seed] base configuration created');
  return true;
}

async function syncRoles(db: Db) {
  for (const r of ROLE_DEFS) {
    await db.query(
      `INSERT INTO roles (key, name, description, record_scope) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, record_scope = EXCLUDED.record_scope`,
      [r.key, r.name, r.description, r.scope],
    );
    await db.query('DELETE FROM role_permissions WHERE role_key = ?', [r.key]);
    for (const p of r.permissions) await db.query('INSERT INTO role_permissions (role_key, permission) VALUES (?, ?)', [r.key, p]);
  }
}

export const DEMO_PASSWORD = 'Password@123';

/** Users + team. Creates a bootstrap admin when the users table is empty. */
export async function seedUsers(db: Db, opts: { demo: boolean }, log = console.log) {
  const c = await db.one<{ c: number }>('SELECT count(*)::int AS c FROM users');
  if (c && c.c > 0) return;
  const password = process.env.INITIAL_ADMIN_PASSWORD || (opts.demo ? DEMO_PASSWORD : randomToken(12));
  const hash = await bcrypt.hash(password, 10);
  const users = opts.demo
    ? [
        ['founder@crm.local', 'Founder (CEO)', 'founder', false],
        ['manager@crm.local', 'Sales Manager', 'sales_manager', true],
        ['swedha@crm.local', 'Swedha', 'sales_exec', true],
        ['rahul@crm.local', 'Rahul', 'sales_exec', true],
        ['ops@crm.local', 'Lead Ops', 'lead_ops', false],
        ['finance@crm.local', 'Finance', 'finance', false],
        ['admin@crm.local', 'System Admin', 'admin', false],
      ]
    : [[(process.env.INITIAL_ADMIN_EMAIL || 'admin@crm.local').trim().toLowerCase(), 'System Admin', 'admin', false]];
  const ids: Record<string, string> = {};
  await db.tx(async () => {
    for (const [email, name, role, isSales] of users) {
      const id = uuid();
      ids[role as string + ':' + email] = id;
      await db.query('INSERT INTO users (id, email, full_name, password_hash, role, is_sales) VALUES (?, ?, ?, ?, ?, ?)', [id, email, name, hash, role, isSales]);
    }
    await db.query(
      `INSERT INTO users (id, email, full_name, role, is_service, active) VALUES (?, 'integration@crm.local', 'Integration Service', 'service', TRUE, TRUE)`,
      [uuid()],
    );
    if (opts.demo) {
      const mgr = ids['sales_manager:manager@crm.local'];
      const teamId = uuid();
      await db.query('INSERT INTO teams (id, name, manager_id) VALUES (?, ?, ?)', [teamId, 'Sales Team', mgr]);
      const sales = [mgr, ids['sales_exec:swedha@crm.local'], ids['sales_exec:rahul@crm.local']];
      for (const u of sales) await db.query('INSERT INTO team_memberships (id, team_id, user_id) VALUES (?, ?, ?)', [uuid(), teamId, u]);
      const asg = { ...SETTING_DEFAULTS.assignment, eligible_user_ids: [ids['sales_exec:swedha@crm.local'], ids['sales_exec:rahul@crm.local']] };
      await db.query('UPDATE settings SET value = ? WHERE key = ?', [JSON.stringify(asg), 'assignment']);
    }
  });
  // Never echo an operator-supplied password into logs; print only a generated one (shown once).
  const shown = process.env.INITIAL_ADMIN_PASSWORD ? '(the INITIAL_ADMIN_PASSWORD you set)' : password;
  log(`[seed] users created. Login with ${users.map((u) => u[0]).join(' / ')} and password ${shown} (change it immediately).`);
}

/** Synthetic demo data (no real PII) so dashboards and flows can be explored. */
export async function seedDemoData(db: Db, log = console.log) {
  const existing = await db.one<{ c: number }>('SELECT count(*)::int AS c FROM leads');
  if (existing && existing.c > 0) return;
  const users = await db.query<any>(`SELECT id, role, email FROM users WHERE is_sales = TRUE AND role = 'sales_exec'`);
  if (!users.length) return;
  const sources = await db.query<any>('SELECT id, slug FROM lead_sources');
  const services = await db.query<any>('SELECT id, slug FROM service_categories');
  const stages = await db.query<any>('SELECT * FROM deal_stages ORDER BY sort');
  const pipeline = await db.one<any>('SELECT id FROM pipelines WHERE is_default');
  const firstNames = ['Arjun', 'Priya', 'Karthik', 'Meera', 'Vikram', 'Ananya', 'Rohan', 'Divya', 'Suresh', 'Lakshmi', 'Nikhil', 'Kavya', 'Aditya', 'Sneha', 'Rahul', 'Pooja', 'Manoj', 'Deepa', 'Ganesh', 'Isha'];
  const companies = ['Sunrise Textiles', 'Ashwin Architects', 'Nova Diagnostics', 'Greenleaf Foods', 'Metro Logistics', 'Pixel Studio', 'Vertex Realty', 'Bluewave Exports', 'Zenith Clinics', 'Orbit Retail', 'Kaveri Hotels', 'Prism Education', 'Summit Auto Parts', 'Lotus Pharma', 'Atlas Engineering'];
  const statuses = ['new', 'attempting_contact', 'connected', 'qualified', 'nurture', 'disqualified', 'converted'];
  const now = Date.now();
  const rnd = (n: number) => Math.floor(Math.random() * n);
  await db.tx(async () => {
    for (let i = 0; i < 60; i++) {
      const name = `${firstNames[i % firstNames.length]} ${String.fromCharCode(65 + (i % 26))}.`;
      const company = companies[i % companies.length];
      const createdAt = new Date(now - rnd(75) * 86400000 - rnd(600) * 60000);
      const owner = i % 9 === 0 ? null : users[i % users.length].id;
      let status = statuses[i % statuses.length];
      if (!owner) status = 'new';
      const phone = `+9198${String(10000000 + i * 7919).slice(0, 8)}`;
      const email = `lead${i}@example.com`;
      const src = sources[i % sources.length];
      const svc = services[i % services.length];
      const leadId = uuid();
      const firstResp = ['new'].includes(status) ? null : new Date(createdAt.getTime() + (5 + rnd(240)) * 60000);
      let orgId: string | null = null;
      if (['qualified', 'converted', 'connected'].includes(status)) {
        orgId = uuid();
        await db.query('INSERT INTO organizations (id, company_name, name_normalized, account_owner_id, region) VALUES (?, ?, ?, ?, ?)', [orgId, company + ' ' + (i + 1), normalizeOrg(company + ' ' + (i + 1)), owner, 'Tamil Nadu']);
      }
      await db.query(
        `INSERT INTO leads (id, full_name, email, email_normalized, phone_raw, phone_normalized, company_name, company_normalized, organization_id,
          source_id, service_category_id, owner_id, lifecycle_status, priority, consent_status, message, qualification, disqualification_reason,
          nurture_reason, nurture_review_at, first_response_at, last_activity_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          leadId, name, email, normalizeEmail(email), phone, normalizePhone(phone), company, normalizeOrg(company), orgId,
          src.id, svc.id, owner, status, ['low', 'medium', 'high'][i % 3], i % 4 === 0 ? 'opt_in' : 'unknown',
          `Interested in ${svc.slug.replace(/_/g, ' ')} for our business.`,
          JSON.stringify(['qualified', 'converted'].includes(status) ? { problem: 'Manual processes slowing operations', timeline: '1-3 months', budget_range: '2-5 lakh', decision_maker: 'yes', urgency: 'high' } : {}),
          status === 'disqualified' ? 'Not a fit' : null,
          status === 'nurture' ? 'Timing - future project' : null,
          status === 'nurture' ? new Date(now + rnd(30) * 86400000) : null,
          firstResp, firstResp, createdAt, createdAt,
        ],
      );
      if (owner) {
        await db.query('INSERT INTO lead_assignment_history (id, lead_id, new_owner_id, assigned_at, reason) VALUES (?, ?, ?, ?, ?)', [uuid(), leadId, owner, createdAt, 'Demo seed']);
      }
      if (firstResp && owner) {
        await db.query(
          `INSERT INTO activities (id, activity_type, is_sales_activity, direction, subject, outcome, occurred_at, actor_id, reference_type, reference_id, duration_seconds)
           VALUES (?, 'call', TRUE, 'outbound', 'Intro call', 'Connected', ?, ?, 'lead', ?, ?)`,
          [uuid(), firstResp, owner, leadId, 300 + rnd(600)],
        );
      }
      if (owner && !['disqualified', 'converted'].includes(status)) {
        const due = new Date(now + (rnd(10) - 4) * 86400000);
        await db.query(
          `INSERT INTO tasks (id, subject, task_type, reference_type, reference_id, owner_id, due_at, priority) VALUES (?, ?, 'follow_up', 'lead', ?, ?, ?, 'medium')`,
          [uuid(), `Follow up with ${name}`, leadId, owner, due],
        );
        await db.query('UPDATE leads SET next_action = ?, next_action_at = ? WHERE id = ?', [`Follow up with ${name}`, due, leadId]);
      }
      if (status === 'converted' && owner) {
        const contactId = uuid();
        await db.query('INSERT INTO contacts (id, full_name, email, email_normalized, phone_raw, phone_normalized, organization_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [contactId, name, email, normalizeEmail(email), phone, normalizePhone(phone), orgId, owner]);
        const stage = stages[i % stages.length];
        const dealId = uuid();
        const amount = 50000 + rnd(20) * 25000;
        const won = stage.is_won;
        const lost = stage.is_lost;
        await db.query(
          `INSERT INTO deals (id, title, lead_id, organization_id, primary_contact_id, service_category_id, pipeline_id, stage_id, owner_id, amount, currency,
             probability, expected_close_at, outcome, closed_at, final_value, win_evidence, loss_reason, needs_summary, scope_summary, created_at, stage_entered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            dealId, `${company} - ${svc.slug.replace(/_/g, ' ')}`, leadId, orgId, contactId, svc.id, pipeline!.id, stage.id, owner, amount,
            stage.probability, new Date(now + (rnd(90) - 20) * 86400000).toISOString().slice(0, 10),
            won ? 'won' : lost ? 'lost' : 'open', won || lost ? new Date(now - rnd(40) * 86400000) : null, won ? amount : null,
            won ? 'Signed agreement' : null, lost ? 'Price' : null, 'Automate order processing', 'Phase 1 automation', createdAt, createdAt,
          ],
        );
        await db.query('INSERT INTO deal_stage_history (id, deal_id, to_stage_id, changed_by, changed_at, reason) VALUES (?, ?, ?, ?, ?, ?)', [uuid(), dealId, stage.id, owner, createdAt, 'Demo seed']);
        await db.query('UPDATE leads SET converted_deal_id = ?, converted_at = ?, contact_id = ? WHERE id = ?', [dealId, createdAt, contactId, leadId]);
        if (won) await db.query('UPDATE organizations SET is_customer = TRUE WHERE id = ?', [orgId]);
      }
    }
  });
  log('[seed] demo data created (60 synthetic leads, deals, tasks)');
}
