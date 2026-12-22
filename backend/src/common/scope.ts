import { AuthUser } from './auth';
import { forbidden, notFound } from './http';
import { Db } from '../db/db';

/** Small helper to compose WHERE clauses with `?` placeholders in order. */
export class Where {
  parts: string[] = [];
  params: any[] = [];
  add(sql: string, ...params: any[]) {
    this.parts.push(sql);
    this.params.push(...params);
    return this;
  }
  addIf(cond: any, sql: string, ...params: any[]) {
    if (cond !== undefined && cond !== null && cond !== '' && cond !== false) this.add(sql, ...params);
    return this;
  }
  merge(w: { sql: string; params: any[] }) {
    return this.add(w.sql, ...w.params);
  }
  get sql() {
    return this.parts.length ? this.parts.map((p) => `(${p})`).join(' AND ') : 'TRUE';
  }
}

type Entity = 'lead' | 'deal' | 'task' | 'contact' | 'organization';

/**
 * Record-level visibility. The same function backs list endpoints, dashboards, exports,
 * background workers acting for a user and AI tools, so the boundary is enforced uniformly.
 */
export function scopeFilter(user: AuthUser, entity: Entity, alias: string): { sql: string; params: any[] } {
  if (user.via === 'system' || user.scope === 'all') return { sql: 'TRUE', params: [] };
  if (user.scope === 'none') return { sql: 'FALSE', params: [] };
  const ids = user.scope === 'team' ? user.visibleOwnerIds : [user.id];
  const shared = (type: string) =>
    `EXISTS (SELECT 1 FROM record_shares rs WHERE rs.entity_type = '${type}' AND rs.entity_id = ${alias}.id AND rs.user_id = ?)`;
  switch (entity) {
    case 'lead':
      // Managers also see the unassigned queue so they can assign it.
      return user.scope === 'team'
        ? { sql: `${alias}.owner_id = ANY(?::uuid[]) OR ${alias}.owner_id IS NULL OR ${shared('lead')}`, params: [ids, user.id] }
        : { sql: `${alias}.owner_id = ANY(?::uuid[]) OR ${shared('lead')}`, params: [ids, user.id] };
    case 'deal':
      return { sql: `${alias}.owner_id = ANY(?::uuid[]) OR ${shared('deal')}`, params: [ids, user.id] };
    case 'task':
      return {
        sql: `${alias}.owner_id = ANY(?::uuid[])
          OR (${alias}.reference_type = 'lead' AND EXISTS (SELECT 1 FROM leads x WHERE x.id = ${alias}.reference_id AND (x.owner_id = ANY(?::uuid[]) OR EXISTS (SELECT 1 FROM record_shares rs WHERE rs.entity_type='lead' AND rs.entity_id = x.id AND rs.user_id = ?))))
          OR (${alias}.reference_type = 'deal' AND EXISTS (SELECT 1 FROM deals x WHERE x.id = ${alias}.reference_id AND (x.owner_id = ANY(?::uuid[]) OR EXISTS (SELECT 1 FROM record_shares rs WHERE rs.entity_type='deal' AND rs.entity_id = x.id AND rs.user_id = ?))))`,
        params: [ids, ids, user.id, ids, user.id],
      };
    case 'contact':
      return {
        sql: `${alias}.owner_id = ANY(?::uuid[])
          OR EXISTS (SELECT 1 FROM leads x WHERE x.contact_id = ${alias}.id AND x.owner_id = ANY(?::uuid[]))
          OR EXISTS (SELECT 1 FROM deals x WHERE (x.primary_contact_id = ${alias}.id OR EXISTS (SELECT 1 FROM deal_stakeholders s WHERE s.deal_id = x.id AND s.contact_id = ${alias}.id)) AND x.owner_id = ANY(?::uuid[]))`,
        params: [ids, ids, ids],
      };
    case 'organization':
      return {
        sql: `${alias}.account_owner_id = ANY(?::uuid[])
          OR EXISTS (SELECT 1 FROM leads x WHERE x.organization_id = ${alias}.id AND x.owner_id = ANY(?::uuid[]))
          OR EXISTS (SELECT 1 FROM deals x WHERE x.organization_id = ${alias}.id AND x.owner_id = ANY(?::uuid[]))`,
        params: [ids, ids, ids],
      };
  }
}

const TABLE: Record<Entity, string> = {
  lead: 'leads',
  deal: 'deals',
  task: 'tasks',
  contact: 'contacts',
  organization: 'organizations',
};

/** Load a single record the user is allowed to see, or throw 404 (never reveal existence). */
export async function loadScoped<T = any>(db: Db, user: AuthUser, entity: Entity, id: string, forUpdate = false): Promise<T> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound(entity);
  const s = scopeFilter(user, entity, 'r');
  const row = await db.one<T>(
    `SELECT r.* FROM ${TABLE[entity]} r WHERE r.id = ? AND (${s.sql})${forUpdate ? ' FOR UPDATE OF r' : ''}`,
    [id, ...s.params],
  );
  if (!row) throw notFound(entity.charAt(0).toUpperCase() + entity.slice(1));
  return row;
}

export function assertCanSeeOwner(user: AuthUser, ownerId: string | null) {
  if (user.scope === 'all' || user.via === 'system') return;
  if (user.scope === 'team' && (!ownerId || user.visibleOwnerIds.includes(ownerId))) return;
  if (ownerId === user.id) return;
  throw forbidden('You cannot assign records outside your team');
}
