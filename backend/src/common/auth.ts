import { CanActivate, ExecutionContext, Injectable, SetMetadata, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { config } from '../config';
import { Db } from '../db/db';
import { forbidden, unauthorized } from './http';
import { RecordScope } from './permissions';
import { sha256 } from './util';

export interface AuthUser {
  id: string;
  email: string;
  full_name: string;
  role: string;
  scope: RecordScope;
  permissions: Set<string>;
  /** For team scope: users whose records this user can see (team members incl. self). */
  visibleOwnerIds: string[];
  managedTeamIds: string[];
  teamIds: string[];
  is_service: boolean;
  timezone: string;
  via: 'jwt' | 'api_key' | 'system';
  requestId?: string;
}

const IS_PUBLIC = 'isPublic';
const PERMS = 'requiredPerms';
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Require ALL listed permissions. */
export const RequirePerm = (...perms: string[]) => SetMetadata(PERMS, perms);

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest();
  return req.user;
});

export function can(user: AuthUser, perm: string) {
  return user.permissions.has(perm);
}
export function requirePerm(user: AuthUser, ...perms: string[]) {
  for (const p of perms) if (!user.permissions.has(p)) throw forbidden(`Missing permission: ${p}`);
}

const cache = new Map<string, { at: number; user: AuthUser }>();
export function invalidateUserCache(userId?: string) {
  if (userId) cache.delete(userId);
  else cache.clear();
}

export async function loadAuthUser(db: Db, userId: string): Promise<AuthUser | null> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < 15000) return { ...hit.user, permissions: new Set(hit.user.permissions) };
  const u = await db.one<any>(
    `SELECT u.id, u.email, u.full_name, u.role, u.is_service, u.timezone, u.active, r.record_scope
       FROM users u JOIN roles r ON r.key = u.role WHERE u.id = ?`,
    [userId],
  );
  if (!u || !u.active) return null;
  const perms = await db.query<{ permission: string }>('SELECT permission FROM role_permissions WHERE role_key = ?', [u.role]);
  const managed = await db.query<{ id: string }>('SELECT id FROM teams WHERE manager_id = ?', [u.id]);
  const teams = await db.query<{ team_id: string }>(
    'SELECT team_id FROM team_memberships WHERE user_id = ? AND ended_at IS NULL',
    [u.id],
  );
  let visible = [u.id];
  if (managed.length) {
    const members = await db.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM team_memberships WHERE ended_at IS NULL AND team_id = ANY(?::uuid[])`,
      [managed.map((m) => m.id)],
    );
    visible = Array.from(new Set([u.id, ...members.map((m) => m.user_id)]));
  }
  const user: AuthUser = {
    id: u.id,
    email: u.email,
    full_name: u.full_name,
    role: u.role,
    scope: u.record_scope,
    permissions: new Set(perms.map((p) => p.permission)),
    visibleOwnerIds: visible,
    managedTeamIds: managed.map((m) => m.id),
    teamIds: teams.map((t) => t.team_id),
    is_service: u.is_service,
    timezone: u.timezone || 'Asia/Kolkata',
    via: 'jwt',
  };
  cache.set(userId, { at: Date.now(), user });
  return { ...user, permissions: new Set(user.permissions) };
}

/** Internal identity used by background workers; still subject to explicit checks in services. */
export function systemUser(): AuthUser {
  return {
    id: '00000000-0000-0000-0000-000000000000',
    email: 'system@crm.local',
    full_name: 'System',
    role: 'system',
    scope: 'all',
    permissions: new Set<string>(),
    visibleOwnerIds: [],
    managedTeamIds: [],
    teamIds: [],
    is_service: true,
    timezone: 'Asia/Kolkata',
    via: 'system',
  };
}

export function signAccessToken(userId: string, role: string) {
  return jwt.sign({ sub: userId, role, typ: 'access' }, config.jwtSecret, {
    expiresIn: config.accessTokenTtlSec,
    issuer: 'crm',
    audience: 'crm-api',
  });
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private reflector: Reflector, private db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    const req = ctx.switchToHttp().getRequest();
    let user: AuthUser | null = null;
    const header: string | undefined = req.headers['authorization'];
    const apiKey: string | undefined = req.headers['x-api-key'];
    if (header?.startsWith('Bearer ')) {
      try {
        const payload: any = jwt.verify(header.slice(7), config.jwtSecret, { issuer: 'crm', audience: 'crm-api' });
        if (payload.typ !== 'access') throw new Error('wrong token type');
        user = await loadAuthUser(this.db, payload.sub);
      } catch {
        if (!isPublic) throw unauthorized('Invalid or expired access token');
      }
    } else if (apiKey) {
      const key = await this.db.one<any>('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL', [sha256(apiKey)]);
      if (!key) throw unauthorized('Invalid API key');
      const u = await loadAuthUser(this.db, key.user_id);
      if (!u) throw unauthorized('API key user disabled');
      const scopes: string[] = key.scopes ?? [];
      u.permissions = new Set([...u.permissions].filter((p) => scopes.includes(p)));
      u.via = 'api_key';
      user = u;
      this.db.query('UPDATE api_keys SET last_used_at = now() WHERE id = ?', [key.id]).catch(() => undefined);
    }
    if (user) {
      user.requestId = req.requestId;
      req.user = user;
    }
    if (isPublic) return true;
    if (!user) throw unauthorized();
    const perms = this.reflector.getAllAndOverride<string[]>(PERMS, [ctx.getHandler(), ctx.getClass()]) ?? [];
    for (const p of perms) if (!user.permissions.has(p)) throw forbidden(`Missing permission: ${p}`);
    return true;
  }
}
