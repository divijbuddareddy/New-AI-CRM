/**
 * Versioned schema migrations (source-controlled). Applied in order, each in its own transaction,
 * and recorded in schema_migrations. Never edit an applied migration: add a new one.
 * Native CRM schema only: nothing here is shared with Frappe/ERPNext.
 */
export const migrations: Array<{ id: string; sql: string }> = [
  {
    id: '001_core',
    sql: `
-- ===================== Identity & access =====================
CREATE TABLE roles (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  record_scope TEXT NOT NULL DEFAULT 'own' CHECK (record_scope IN ('all','team','own','none'))
);
CREATE TABLE role_permissions (
  role_key TEXT NOT NULL REFERENCES roles(key) ON DELETE CASCADE,
  permission TEXT NOT NULL,
  PRIMARY KEY (role_key, permission)
);
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL REFERENCES roles(key),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  is_service BOOLEAN NOT NULL DEFAULT FALSE,
  is_sales BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret_enc TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  phone TEXT,
  last_login_at TIMESTAMPTZ,
  failed_logins INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email));
CREATE TABLE teams (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  manager_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE team_memberships (
  id UUID PRIMARY KEY,
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ
);
CREATE INDEX team_memberships_user_idx ON team_memberships (user_id, ended_at);
CREATE TABLE sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL,
  family_id UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by UUID,
  user_agent TEXT,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sessions_refresh_uq ON sessions (refresh_hash);
CREATE TABLE invitations (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  full_name TEXT,
  role TEXT NOT NULL REFERENCES roles(key),
  team_id UUID REFERENCES teams(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  invited_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE password_resets (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE api_keys (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id),
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes JSONB NOT NULL DEFAULT '[]',
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== Configuration / taxonomies =====================
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE pipelines (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE deal_stages (
  id UUID PRIMARY KEY,
  pipeline_id UUID NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  sort INT NOT NULL,
  probability NUMERIC(5,2) NOT NULL DEFAULT 0,
  is_won BOOLEAN NOT NULL DEFAULT FALSE,
  is_lost BOOLEAN NOT NULL DEFAULT FALSE,
  entry_requirements JSONB NOT NULL DEFAULT '[]',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (pipeline_id, slug)
);
CREATE TABLE service_categories (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  default_pipeline_id UUID REFERENCES pipelines(id),
  qualification_schema JSONB NOT NULL DEFAULT '[]',
  proposal_template TEXT,
  reporting_group TEXT,
  sort INT NOT NULL DEFAULT 0
);
CREATE TABLE lead_sources (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  medium TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort INT NOT NULL DEFAULT 0
);
CREATE TABLE campaigns (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source_id UUID REFERENCES lead_sources(id),
  starts_on DATE,
  ends_on DATE,
  active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE tags (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  color TEXT
);
-- Generic admin-managed lists: disqualification_reason, nurture_reason, loss_reason, task_outcome, win_evidence
CREATE TABLE lookup_values (
  id UUID PRIMARY KEY,
  kind TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort INT NOT NULL DEFAULT 0,
  meta JSONB NOT NULL DEFAULT '{}',
  UNIQUE (kind, slug)
);
CREATE TABLE message_templates (
  id UUID PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('email','whatsapp','sms')),
  name TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  external_template_id TEXT,
  approved BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== CRM core =====================
CREATE TABLE organizations (
  id UUID PRIMARY KEY,
  company_name TEXT NOT NULL,
  name_normalized TEXT NOT NULL,
  website TEXT,
  industry TEXT,
  size_band TEXT,
  region TEXT,
  account_owner_id UUID REFERENCES users(id),
  is_customer BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  legacy_id TEXT,
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX organizations_name_idx ON organizations (name_normalized);
CREATE TABLE contacts (
  id UUID PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT,
  email_normalized TEXT,
  phone_raw TEXT,
  phone_normalized TEXT,
  designation TEXT,
  organization_id UUID REFERENCES organizations(id),
  owner_id UUID REFERENCES users(id),
  preferred_channel TEXT,
  consent_status TEXT NOT NULL DEFAULT 'unknown' CHECK (consent_status IN ('unknown','opt_in','opt_out')),
  archived_at TIMESTAMPTZ,
  legacy_id TEXT,
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX contacts_email_idx ON contacts (email_normalized);
CREATE INDEX contacts_phone_idx ON contacts (phone_normalized);
CREATE INDEX contacts_org_idx ON contacts (organization_id);

CREATE TABLE leads (
  id UUID PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT,
  email_normalized TEXT,
  phone_raw TEXT,
  phone_normalized TEXT,
  company_name TEXT,
  company_normalized TEXT,
  designation TEXT,
  organization_id UUID REFERENCES organizations(id),
  contact_id UUID REFERENCES contacts(id),
  source_id UUID REFERENCES lead_sources(id),
  campaign_id UUID REFERENCES campaigns(id),
  source_detail TEXT,
  channel TEXT,
  service_category_id UUID REFERENCES service_categories(id),
  secondary_service_id UUID REFERENCES service_categories(id),
  owner_id UUID REFERENCES users(id),
  lifecycle_status TEXT NOT NULL DEFAULT 'new'
    CHECK (lifecycle_status IN ('new','attempting_contact','connected','qualified','nurture','disqualified','converted')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  rating INT,
  region TEXT,
  consent_status TEXT NOT NULL DEFAULT 'unknown' CHECK (consent_status IN ('unknown','opt_in','opt_out')),
  message TEXT,
  qualification JSONB NOT NULL DEFAULT '{}',
  disqualification_reason TEXT,
  disqualification_notes TEXT,
  nurture_reason TEXT,
  nurture_review_at TIMESTAMPTZ,
  first_response_at TIMESTAMPTZ,
  sla_due_at TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ,
  next_action TEXT,
  next_action_at TIMESTAMPTZ,
  next_action_exception TEXT,
  converted_at TIMESTAMPTZ,
  converted_deal_id UUID,
  merged_into_id UUID REFERENCES leads(id),
  possible_duplicate_of UUID REFERENCES leads(id),
  duplicate_reviewed_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  legacy_id TEXT,
  legacy_status TEXT,
  version INT NOT NULL DEFAULT 1,
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX leads_owner_status_created_idx ON leads (owner_id, lifecycle_status, created_at);
CREATE INDEX leads_source_campaign_created_idx ON leads (source_id, campaign_id, created_at);
CREATE INDEX leads_email_idx ON leads (email_normalized);
CREATE INDEX leads_phone_idx ON leads (phone_normalized);
CREATE INDEX leads_company_idx ON leads (company_normalized);
CREATE INDEX leads_next_action_idx ON leads (next_action_at);
CREATE UNIQUE INDEX leads_legacy_uq ON leads (legacy_id) WHERE legacy_id IS NOT NULL;

CREATE TABLE lead_tags (
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (lead_id, tag_id)
);
CREATE TABLE lead_assignment_history (
  id UUID PRIMARY KEY,
  lead_id UUID NOT NULL REFERENCES leads(id),
  previous_owner_id UUID REFERENCES users(id),
  new_owner_id UUID REFERENCES users(id),
  assigned_by UUID REFERENCES users(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT,
  rule_id UUID
);
CREATE INDEX lead_assignment_history_lead_idx ON lead_assignment_history (lead_id, assigned_at);
CREATE TABLE lead_merges (
  id UUID PRIMARY KEY,
  survivor_id UUID NOT NULL REFERENCES leads(id),
  merged_id UUID NOT NULL REFERENCES leads(id),
  merged_by UUID REFERENCES users(id),
  merged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  snapshot JSONB NOT NULL
);
CREATE TABLE record_shares (
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id),
  granted_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, entity_id, user_id)
);

CREATE TABLE deals (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL,
  lead_id UUID REFERENCES leads(id),
  organization_id UUID REFERENCES organizations(id),
  primary_contact_id UUID REFERENCES contacts(id),
  service_category_id UUID REFERENCES service_categories(id),
  pipeline_id UUID NOT NULL REFERENCES pipelines(id),
  stage_id UUID NOT NULL REFERENCES deal_stages(id),
  owner_id UUID REFERENCES users(id),
  amount NUMERIC(14,2),
  currency TEXT NOT NULL DEFAULT 'INR',
  recurring_value NUMERIC(14,2),
  term_months INT,
  probability NUMERIC(5,2) NOT NULL DEFAULT 0,
  probability_override BOOLEAN NOT NULL DEFAULT FALSE,
  expected_close_at DATE,
  stage_entered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  outcome TEXT NOT NULL DEFAULT 'open' CHECK (outcome IN ('open','won','lost')),
  closed_at TIMESTAMPTZ,
  final_value NUMERIC(14,2),
  win_evidence TEXT,
  win_evidence_ref TEXT,
  loss_reason TEXT,
  loss_notes TEXT,
  competitor TEXT,
  handover_notes TEXT,
  needs_summary TEXT,
  scope_summary TEXT,
  decision_process TEXT,
  risks TEXT,
  next_action TEXT,
  next_action_at TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ,
  conversion_key TEXT UNIQUE,
  archived_at TIMESTAMPTZ,
  legacy_id TEXT,
  legacy_status TEXT,
  version INT NOT NULL DEFAULT 1,
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX deals_owner_stage_close_idx ON deals (owner_id, stage_id, expected_close_at);
CREATE INDEX deals_outcome_closed_idx ON deals (outcome, closed_at);
CREATE INDEX deals_org_idx ON deals (organization_id);
CREATE INDEX deals_lead_idx ON deals (lead_id);
CREATE UNIQUE INDEX deals_legacy_uq ON deals (legacy_id) WHERE legacy_id IS NOT NULL;
ALTER TABLE leads ADD CONSTRAINT leads_converted_deal_fk FOREIGN KEY (converted_deal_id) REFERENCES deals(id);

CREATE TABLE deal_stakeholders (
  id UUID PRIMARY KEY,
  deal_id UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id),
  role TEXT,
  UNIQUE (deal_id, contact_id)
);
CREATE TABLE deal_stage_history (
  id UUID PRIMARY KEY,
  deal_id UUID NOT NULL REFERENCES deals(id),
  from_stage_id UUID REFERENCES deal_stages(id),
  to_stage_id UUID NOT NULL REFERENCES deal_stages(id),
  changed_by UUID REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT,
  duration_in_stage_seconds BIGINT
);
CREATE INDEX deal_stage_history_deal_idx ON deal_stage_history (deal_id, changed_at);

CREATE TABLE proposals (
  id UUID PRIMARY KEY,
  deal_id UUID NOT NULL REFERENCES deals(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending_approval','approved','sent','accepted','rejected','expired','withdrawn')),
  amount NUMERIC(14,2),
  currency TEXT NOT NULL DEFAULT 'INR',
  current_version INT NOT NULL DEFAULT 1,
  link_url TEXT,
  file_id UUID,
  sent_at TIMESTAMPTZ,
  valid_until DATE,
  follow_up_at TIMESTAMPTZ,
  approved_by UUID REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  responded_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX proposals_deal_idx ON proposals (deal_id);
CREATE TABLE proposal_versions (
  id UUID PRIMARY KEY,
  proposal_id UUID NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  version_number INT NOT NULL,
  amount NUMERIC(14,2),
  link_url TEXT,
  file_id UUID,
  notes TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (proposal_id, version_number)
);
CREATE TABLE handoffs (
  id UUID PRIMARY KEY,
  deal_id UUID NOT NULL UNIQUE REFERENCES deals(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','acknowledged','failed')),
  notes TEXT,
  external_system TEXT,
  external_ref TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== Sales execution =====================
CREATE TABLE tasks (
  id UUID PRIMARY KEY,
  subject TEXT NOT NULL,
  description TEXT,
  task_type TEXT NOT NULL DEFAULT 'follow_up' CHECK (task_type IN ('follow_up','call','meeting','email','whatsapp','todo','review')),
  reference_type TEXT CHECK (reference_type IN ('lead','deal','organization','contact')),
  reference_id UUID,
  owner_id UUID REFERENCES users(id),
  due_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  outcome TEXT,
  outcome_notes TEXT,
  completed_at TIMESTAMPTZ,
  completed_by UUID REFERENCES users(id),
  idempotency_key TEXT UNIQUE,
  source TEXT NOT NULL DEFAULT 'user',
  legacy_id TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX tasks_owner_status_due_idx ON tasks (owner_id, status, due_at);
CREATE INDEX tasks_reference_idx ON tasks (reference_type, reference_id, status);

CREATE TABLE activities (
  id UUID PRIMARY KEY,
  activity_type TEXT NOT NULL,
  is_sales_activity BOOLEAN NOT NULL DEFAULT FALSE,
  direction TEXT CHECK (direction IN ('inbound','outbound','internal')),
  subject TEXT,
  body TEXT,
  outcome TEXT,
  duration_seconds INT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id UUID REFERENCES users(id),
  actor_kind TEXT NOT NULL DEFAULT 'user' CHECK (actor_kind IN ('user','automation','integration','system','ai')),
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  task_id UUID REFERENCES tasks(id),
  provider TEXT,
  provider_message_id TEXT,
  meta JSONB NOT NULL DEFAULT '{}',
  legacy_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX activities_reference_idx ON activities (reference_type, reference_id, occurred_at);
CREATE INDEX activities_actor_idx ON activities (actor_id, occurred_at);
CREATE UNIQUE INDEX activities_provider_msg_uq ON activities (provider, provider_message_id) WHERE provider_message_id IS NOT NULL;
-- Controlled relation so one activity is visible from several records (e.g. lead + converted deal) without duplication
CREATE TABLE activity_links (
  activity_id UUID NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  PRIMARY KEY (activity_id, reference_type, reference_id)
);
CREATE INDEX activity_links_ref_idx ON activity_links (reference_type, reference_id);

CREATE TABLE consent_events (
  id UUID PRIMARY KEY,
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('opt_in','opt_out')),
  source TEXT,
  actor_id UUID REFERENCES users(id),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id UUID PRIMARY KEY,
  recipient_id UUID NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  entity_type TEXT,
  entity_id UUID,
  channel TEXT NOT NULL DEFAULT 'in_app',
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread','read')),
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ
);
CREATE INDEX notifications_recipient_idx ON notifications (recipient_id, status, created_at);

CREATE TABLE sales_targets (
  id UUID PRIMARY KEY,
  period_type TEXT NOT NULL CHECK (period_type IN ('month','quarter')),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  user_id UUID REFERENCES users(id),
  team_id UUID REFERENCES teams(id),
  metric TEXT NOT NULL CHECK (metric IN ('new_leads','leads_handled','meetings','proposals','wins','revenue')),
  target_value NUMERIC(14,2) NOT NULL,
  currency TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR team_id IS NOT NULL)
);

CREATE TABLE saved_views (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  entity TEXT NOT NULL,
  name TEXT NOT NULL,
  filters JSONB NOT NULL DEFAULT '{}',
  columns JSONB NOT NULL DEFAULT '[]',
  is_shared BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== Audit =====================
CREATE TABLE audit_logs (
  id UUID PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  actor_id UUID REFERENCES users(id),
  actor_kind TEXT NOT NULL DEFAULT 'user',
  action TEXT NOT NULL,
  before_json JSONB,
  after_json JSONB,
  reason TEXT,
  request_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_entity_idx ON audit_logs (entity_type, entity_id, occurred_at);
CREATE INDEX audit_logs_actor_idx ON audit_logs (actor_id, occurred_at);

-- ===================== Events, jobs & automation =====================
CREATE TABLE outbox_events (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  payload JSONB NOT NULL,
  payload_version INT NOT NULL DEFAULT 1,
  actor_id UUID,
  actor_kind TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','processed','failed')),
  retry_count INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ
);
CREATE INDEX outbox_events_status_idx ON outbox_events (status, created_at);

CREATE TABLE jobs (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','dead')),
  run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  last_error TEXT,
  locked_at TIMESTAMPTZ,
  locked_by TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX jobs_status_run_idx ON jobs (status, run_at);

CREATE TABLE automation_rules (
  id UUID PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  trigger_event TEXT NOT NULL,
  selector JSONB,
  conditions JSONB NOT NULL DEFAULT '[]',
  actions JSONB NOT NULL DEFAULT '[]',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  priority INT NOT NULL DEFAULT 100,
  release TEXT,
  owner_id UUID REFERENCES users(id),
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE automation_versions (
  id UUID PRIMARY KEY,
  rule_id UUID NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  version INT NOT NULL,
  snapshot JSONB NOT NULL,
  changed_by UUID REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (rule_id, version)
);
CREATE TABLE automation_runs (
  id UUID PRIMARY KEY,
  rule_id UUID NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  rule_version INT NOT NULL,
  event_id UUID,
  entity_type TEXT,
  entity_id UUID,
  status TEXT NOT NULL CHECK (status IN ('running','success','failed','skipped','dead')),
  attempt INT NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL UNIQUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  error TEXT,
  result JSONB
);
CREATE INDEX automation_runs_rule_idx ON automation_runs (rule_id, started_at);
CREATE INDEX automation_runs_status_idx ON automation_runs (status, started_at);

-- ===================== Integrations =====================
CREATE TABLE integration_connections (
  id UUID PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('email','whatsapp','telephony','accounting','webhook_out','web_form','calendar','delivery')),
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','error')),
  config JSONB NOT NULL DEFAULT '{}',
  secret_enc TEXT,
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE webhook_events (
  id UUID PRIMARY KEY,
  connection_id UUID REFERENCES integration_connections(id),
  provider TEXT NOT NULL,
  external_event_id TEXT NOT NULL,
  signature_valid BOOLEAN NOT NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','rejected','failed')),
  payload JSONB,
  error TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_event_id)
);
CREATE TABLE webhook_deliveries (
  id UUID PRIMARY KEY,
  connection_id UUID NOT NULL REFERENCES integration_connections(id) ON DELETE CASCADE,
  outbox_event_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts INT NOT NULL DEFAULT 0,
  response_code INT,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (connection_id, outbox_event_id)
);
CREATE TABLE external_revenue_references (
  id UUID PRIMARY KEY,
  deal_id UUID REFERENCES deals(id),
  organization_id UUID REFERENCES organizations(id),
  connection_id UUID REFERENCES integration_connections(id),
  external_system TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('quotation','sales_order','invoice','credit_note','payment')),
  external_record_id TEXT NOT NULL,
  external_customer_id TEXT,
  external_invoice_id TEXT,
  amount NUMERIC(14,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  doc_date DATE NOT NULL,
  verification_status TEXT NOT NULL CHECK (verification_status IN ('verified','manual','unverified')),
  notes TEXT,
  last_synced_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (external_system, doc_type, external_record_id)
);
CREATE INDEX ext_rev_deal_idx ON external_revenue_references (deal_id);

CREATE TABLE files (
  id UUID PRIMARY KEY,
  storage_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT,
  size_bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  entity_type TEXT,
  entity_id UUID,
  scan_status TEXT NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending','clean','infected','blocked')),
  uploaded_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE imports (
  id UUID PRIMARY KEY,
  entity TEXT NOT NULL,
  filename TEXT,
  status TEXT NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed','committed','rolled_back','failed')),
  mapping JSONB NOT NULL DEFAULT '{}',
  total_rows INT NOT NULL DEFAULT 0,
  ok_rows INT NOT NULL DEFAULT 0,
  error_rows INT NOT NULL DEFAULT 0,
  errors JSONB NOT NULL DEFAULT '[]',
  rows_data JSONB,
  created_ids JSONB NOT NULL DEFAULT '[]',
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  committed_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ
);

-- ===================== AI foundation =====================
CREATE TABLE ai_audit_logs (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  feature TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  prompt_template_version TEXT,
  input_refs JSONB NOT NULL DEFAULT '{}',
  tool_calls JSONB NOT NULL DEFAULT '[]',
  output TEXT,
  status TEXT NOT NULL,
  error TEXT,
  latency_ms INT,
  tokens_in INT,
  tokens_out INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE ai_approvals (
  id UUID PRIMARY KEY,
  requested_by UUID REFERENCES users(id),
  feature TEXT NOT NULL,
  tool TEXT NOT NULL,
  args JSONB NOT NULL,
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','executed','failed')),
  decided_by UUID REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== Legacy migration traceability =====================
CREATE TABLE migration_batches (
  id UUID PRIMARY KEY,
  source TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('profile','load')),
  status TEXT NOT NULL,
  stats JSONB NOT NULL DEFAULT '{}',
  report JSONB NOT NULL DEFAULT '{}',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE TABLE legacy_id_map (
  id UUID PRIMARY KEY,
  batch_id UUID REFERENCES migration_batches(id),
  legacy_system TEXT NOT NULL,
  legacy_doctype TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  migrated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (legacy_system, legacy_doctype, legacy_id)
);
`,
  },
  {
    id: '002_sales_enhancements',
    sql: `
ALTER TABLE leads ADD COLUMN campaign_source TEXT CHECK (campaign_source IN ('email','whatsapp','linkedin'));
ALTER TABLE leads ADD COLUMN pipeline_stage TEXT NOT NULL DEFAULT 'new' CHECK (pipeline_stage IN ('new','interested','demo_done','proposal_sent','closed_won','closed_lost'));
ALTER TABLE leads ADD COLUMN interested_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN proposal_sent_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN quoted_value NUMERIC(14,2);
ALTER TABLE leads ADD COLUMN closed_value NUMERIC(14,2);
ALTER TABLE leads ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'not_applicable' CHECK (payment_status IN ('not_applicable','pending','paid'));
ALTER TABLE leads ADD COLUMN payment_link TEXT;
ALTER TABLE leads ADD COLUMN paid_at TIMESTAMPTZ;
CREATE INDEX leads_campaign_source_idx ON leads (campaign_source, created_at);
CREATE INDEX leads_pipeline_stage_idx ON leads (pipeline_stage);
CREATE TABLE payment_reminder_logs (
  id UUID PRIMARY KEY,
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  attempt_no INT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  recipient_email TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','failed')),
  error TEXT,
  next_scheduled_at TIMESTAMPTZ,
  UNIQUE (lead_id, attempt_no)
);
UPDATE leads SET pipeline_stage = 'interested', interested_at = updated_at WHERE lifecycle_status IN ('qualified','converted');
UPDATE leads SET pipeline_stage = 'proposal_sent', proposal_sent_at = d.stage_entered_at, quoted_value = d.amount, payment_status = 'pending'
  FROM deals d, deal_stages s WHERE d.id = leads.converted_deal_id AND s.id = d.stage_id AND d.outcome = 'open' AND s.slug IN ('proposal_sent','negotiation','verbal_commitment');
UPDATE leads SET pipeline_stage = 'closed_won', quoted_value = d.amount, closed_value = d.final_value, payment_status = 'pending'
  FROM deals d WHERE d.id = leads.converted_deal_id AND d.outcome = 'won';
UPDATE leads SET pipeline_stage = 'closed_lost' FROM deals d WHERE d.id = leads.converted_deal_id AND d.outcome = 'lost';
UPDATE leads SET pipeline_stage = 'closed_lost' WHERE lifecycle_status = 'disqualified';
`,
  },
  {
    id: '003_demo_meetings_lead_actions',
    sql: `
CREATE TABLE demo_meetings (
  id UUID PRIMARY KEY,
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  meeting_datetime TIMESTAMPTZ NOT NULL,
  notes TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','zoom')),
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX demo_meetings_lead_idx ON demo_meetings (lead_id, meeting_datetime);
INSERT INTO demo_meetings (id, lead_id, meeting_datetime, notes, source, created_by, created_at)
  SELECT id, reference_id, occurred_at, COALESCE(body, ''), 'manual', actor_id, created_at FROM activities WHERE reference_type = 'lead' AND meta->>'demo' = 'true';
CREATE VIEW lead_actions AS
  SELECT t.id, l.id AS lead_id, t.subject AS next_action_step, t.owner_id AS action_owner_id, t.due_at AS due_date,
         CASE t.status WHEN 'done' THEN 'completed' ELSE 'open' END AS status, t.created_at
    FROM tasks t JOIN leads l ON (t.reference_type = 'lead' AND t.reference_id = l.id) OR (t.reference_type = 'deal' AND t.reference_id = l.converted_deal_id)
   WHERE t.status <> 'cancelled';
`,
  },
  {
    id: '004_outreach_stats_meeting_reminders',
    sql: `
ALTER TABLE integration_connections DROP CONSTRAINT integration_connections_kind_check;
ALTER TABLE integration_connections ADD CONSTRAINT integration_connections_kind_check
  CHECK (kind IN ('email','whatsapp','telephony','accounting','webhook_out','web_form','calendar','delivery','outreach'));
CREATE TABLE outreach_daily_stats (
  connection_id UUID NOT NULL REFERENCES integration_connections(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email','whatsapp','linkedin')),
  day DATE NOT NULL,
  sent INT NOT NULL DEFAULT 0,
  opens INT NOT NULL DEFAULT 0,
  clicks INT NOT NULL DEFAULT 0,
  replies INT NOT NULL DEFAULT 0,
  bounces INT NOT NULL DEFAULT 0,
  unsubscribes INT NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, day)
);
CREATE TABLE meeting_reminder_logs (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  meeting_at TIMESTAMPTZ NOT NULL,
  recipient_email TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','failed')),
  attempts INT NOT NULL DEFAULT 1,
  error TEXT,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, meeting_at)
);
`,
  },
];
