import { Injectable } from '@nestjs/common';
import { Db } from '../db/db';
import { AuthUser } from '../common/auth';
import { uuid } from '../common/util';

/** Versioned domain event catalogue (payload_version bumps when a payload shape changes). */
export const EVENTS = {
  LEAD_CREATED: 'lead.created',
  LEAD_UPDATED: 'lead.updated',
  LEAD_ASSIGNED: 'lead.assigned',
  LEAD_STATUS_CHANGED: 'lead.status_changed',
  LEAD_CONVERTED: 'lead.converted',
  LEAD_MERGED: 'lead.merged',
  DEAL_CREATED: 'deal.created',
  DEAL_UPDATED: 'deal.updated',
  DEAL_STAGE_CHANGED: 'deal.stage_changed',
  DEAL_WON: 'deal.won',
  DEAL_LOST: 'deal.lost',
  DEAL_REOPENED: 'deal.reopened',
  TASK_CREATED: 'task.created',
  TASK_COMPLETED: 'task.completed',
  ACTIVITY_LOGGED: 'activity.logged',
  PROPOSAL_SENT: 'proposal.sent',
  PROPOSAL_STATUS_CHANGED: 'proposal.status_changed',
  REVENUE_SYNCED: 'revenue.synced',
} as const;

type Listener = () => void;

@Injectable()
export class EventsService {
  private listeners: Listener[] = [];
  constructor(private db: Db) {}

  onEmitted(l: Listener) {
    this.listeners.push(l);
  }

  /**
   * Record a domain event in the transactional outbox. Must be called inside the same
   * transaction as the business change, so a rolled-back change never emits an event.
   */
  async emit(
    eventType: string,
    entityType: string,
    entityId: string | null,
    payload: Record<string, any>,
    actor?: AuthUser | null,
    payloadVersion = 1,
  ) {
    const id = uuid();
    await this.db.query(
      `INSERT INTO outbox_events (id, event_type, entity_type, entity_id, payload, payload_version, actor_id, actor_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        eventType,
        entityType,
        entityId,
        payload,
        payloadVersion,
        actor && actor.via !== 'system' ? actor.id : null,
        actorKind(actor),
      ],
    );
    this.db.afterCommit(() => this.listeners.forEach((l) => l()));
    return id;
  }

  /** Append-only audit record (who changed what, before/after, why). */
  async audit(
    actor: AuthUser | null | undefined,
    entityType: string,
    entityId: string | null,
    action: string,
    before?: any,
    after?: any,
    reason?: string | null,
  ) {
    await this.db.query(
      `INSERT INTO audit_logs (id, entity_type, entity_id, actor_id, actor_kind, action, before_json, after_json, reason, request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        uuid(),
        entityType,
        entityId,
        actor && actor.via !== 'system' ? actor.id : null,
        actorKind(actor),
        action,
        before ? stripSecrets(before) : null,
        after ? stripSecrets(after) : null,
        reason ?? null,
        actor?.requestId ?? null,
      ],
    );
  }
}

export function actorKind(actor?: AuthUser | null) {
  if (!actor) return 'system';
  if (actor.via === 'system') return (actor as any).kind ?? 'automation';
  if (actor.via === 'api_key') return 'integration';
  return 'user';
}

const SECRET_KEYS = /pass|secret|token|hash|api_key|mfa/i;
function stripSecrets(o: any): any {
  if (!o || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(stripSecrets);
  const r: any = {};
  for (const [k, v] of Object.entries(o)) r[k] = SECRET_KEYS.test(k) ? '[redacted]' : v;
  return r;
}

/** Shallow diff of changed keys for audit. */
export function diff(before: Record<string, any>, after: Record<string, any>) {
  const b: any = {};
  const a: any = {};
  for (const k of Object.keys(after)) {
    const bv = before[k] instanceof Date ? before[k].toISOString() : before[k];
    const av = after[k] instanceof Date ? after[k].toISOString() : after[k];
    if (JSON.stringify(bv) !== JSON.stringify(av)) {
      b[k] = bv;
      a[k] = av;
    }
  }
  return { before: b, after: a, changed: Object.keys(a) };
}
