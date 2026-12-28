import { Injectable } from '@nestjs/common';
import { Db } from '../db/db';
import { WorkingHours } from '../common/util';
import { config } from '../config';

export const SETTING_DEFAULTS: Record<string, any> = {
  company: { name: 'AI Automation Labs LLP', base_currency: 'INR', default_timezone: 'Asia/Kolkata' },
  working_hours: {
    timezone: 'Asia/Kolkata',
    days: [1, 2, 3, 4, 5, 6],
    start: '09:30',
    end: '18:30',
    holidays: [],
  } as WorkingHours,
  sla: {
    first_response_minutes: 30,
    unassigned_alert_minutes: 5,
    escalate_after_minutes: 120,
    proposal_followup_days: 3,
    close_date_grace_days: 0,
    first_contact_task_minutes: 30,
  },
  assignment: {
    mode: 'round_robin', // round_robin | workload | manual
    eligible_user_ids: [] as string[],
    last_assigned_user_id: null as string | null,
  },
  qualification_required_fields: ['service_category_id', 'qualification.problem', 'qualification.timeline'],
  win_policy: { require_evidence: true, require_final_value: true },
  digest: { enabled: true, hour_local: 9 },
  // Open self-service sign-up. Off by default; new accounts get `role` (never admin/founder).
  signup: { enabled: false, role: 'sales_exec' },
  ai: {
    enabled: false,
    provider: 'mock', // mock | anthropic
    model: config.aiModel,
    allow_external_providers: false,
    redact_pii: true,
    effort: 'medium', // low | medium | high
    timeout_ms: 120000,
    max_output_tokens: 16000,
    features: {
      lead_summary: true,
      qualification_assistant: true,
      next_best_action: true,
      message_drafting: true,
      meeting_prep: true,
      call_extraction: true,
      lead_scoring: true,
      analytics_copilot: true,
      automation_agent: true,
    },
  },
  communication: { rate_limit_per_minute: 30 },
  // Email follow-up for leads at Proposal Sent with payment pending. Off until an admin turns it on.
  payment_reminders: {
    enabled: false,
    interval_days: 2,
    max_reminders: 5,
    subject: 'Payment pending for your proposal',
    body: 'Hi {{name}},\n\nThis is a reminder that payment for your proposal {{amount}} is still pending.\n\nYou can pay securely here: {{payment_link}}\n\nIf you have already paid, please ignore this email.\n\nThank you,\nAI Automation Labs',
  },
  // Email to the client before a scheduled meeting task. Off until an admin turns it on.
  meeting_reminders: {
    enabled: false,
    hours_before: 24,
    subject: 'Reminder: our meeting on {{when}}',
    body: 'Hi {{name}},\n\nThis is a reminder about our meeting on {{when}}.\n\nIf you need to change the time, just reply to this email.\n\nThank you,\nAI Automation Labs',
  },
};

@Injectable()
export class SettingsService {
  private cache = new Map<string, { at: number; v: any }>();
  constructor(private db: Db) {}

  async get<T = any>(key: string): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 5000 && !this.db.inTx()) return structuredClone(hit.v);
    const row = await this.db.one<{ value: any }>('SELECT value FROM settings WHERE key = ?', [key]);
    const def = SETTING_DEFAULTS[key];
    let v = row ? row.value : def;
    if (row && def && typeof def === 'object' && !Array.isArray(def)) v = { ...def, ...row.value };
    this.cache.set(key, { at: Date.now(), v });
    return structuredClone(v);
  }

  async set(key: string, value: any, userId?: string | null) {
    await this.db.query(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), userId ?? null],
    );
    this.cache.delete(key);
  }

  async all() {
    const out: Record<string, any> = {};
    for (const k of Object.keys(SETTING_DEFAULTS)) out[k] = await this.get(k);
    return out;
  }

  workingHours() {
    return this.get<WorkingHours>('working_hours');
  }
}
