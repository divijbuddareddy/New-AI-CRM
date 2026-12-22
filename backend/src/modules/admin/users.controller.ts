import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, RequirePerm, invalidateUserCache } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, notFound, parse } from '../../common/http';
import { randomToken, sha256, uuid } from '../../common/util';
import { config } from '../../config';
import { EventsService } from '../../core/events.service';
import { NotificationsService } from '../notifications/notifications.service';

@ApiTags('users')
@Controller()
export class UsersController {
  constructor(private db: Db, private events: EventsService, private notifications: NotificationsService) {}

  /** Lightweight directory (any signed-in user) for owner pickers. */
  @Get('directory/users')
  async directory() {
    return this.db.query(
      `SELECT u.id, u.full_name, u.email, u.role, u.is_sales, u.active,
         (SELECT array_agg(team_id) FROM team_memberships m WHERE m.user_id = u.id AND m.ended_at IS NULL) AS team_ids
       FROM users u WHERE NOT u.is_service ORDER BY u.active DESC, u.full_name`,
    );
  }

  @Get('directory/teams')
  async teamsDirectory() {
    return this.db.query(
      `SELECT t.id, t.name, t.manager_id,
         COALESCE((SELECT array_agg(user_id) FROM team_memberships m WHERE m.team_id = t.id AND m.ended_at IS NULL), '{}') AS member_ids
       FROM teams t ORDER BY t.name`,
    );
  }

  @Get('admin/roles')
  @RequirePerm(P.USER_MANAGE)
  async roles() {
    const roles = await this.db.query<any>('SELECT * FROM roles ORDER BY key');
    const perms = await this.db.query<any>('SELECT * FROM role_permissions');
    return roles.map((r) => ({ ...r, permissions: perms.filter((p) => p.role_key === r.key).map((p) => p.permission).sort() }));
  }

  @Get('admin/users')
  @RequirePerm(P.USER_MANAGE)
  async users() {
    return this.db.query(
      `SELECT id, email, full_name, role, active, is_service, is_sales, mfa_enabled, timezone, phone, last_login_at, locked_until, created_at
       FROM users ORDER BY created_at`,
    );
  }

  @Patch('admin/users/:id')
  @RequirePerm(P.USER_MANAGE)
  async updateUser(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(
      z.object({
        full_name: z.string().min(2).max(120).optional(),
        role: z.string().optional(),
        active: z.boolean().optional(),
        is_sales: z.boolean().optional(),
        timezone: z.string().max(60).optional(),
        phone: z.string().max(30).nullable().optional(),
        unlock: z.boolean().optional(),
      }),
      body,
    );
    const before = await this.db.one<any>('SELECT id, full_name, role, active, is_sales, timezone, phone FROM users WHERE id = ?', [id]);
    if (!before) throw notFound('User');
    if (id === u.id && (b.active === false || (b.role && b.role !== before.role))) throw badRequest('You cannot deactivate or change the role of your own account');
    if (b.role && !(await this.db.one('SELECT key FROM roles WHERE key = ?', [b.role]))) throw badRequest('Unknown role');
    if (b.timezone) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: b.timezone });
      } catch {
        throw badRequest('Unknown timezone');
      }
    }
    await this.db.tx(async () => {
      await this.db.query(
        `UPDATE users SET full_name = COALESCE(?, full_name), role = COALESCE(?, role), active = COALESCE(?, active),
           is_sales = COALESCE(?, is_sales), timezone = COALESCE(?, timezone), phone = CASE WHEN ? THEN ? ELSE phone END,
           locked_until = CASE WHEN ? THEN NULL ELSE locked_until END, failed_logins = CASE WHEN ? THEN 0 ELSE failed_logins END,
           updated_at = now() WHERE id = ?`,
        [b.full_name, b.role, b.active, b.is_sales, b.timezone, b.phone !== undefined, b.phone ?? null, !!b.unlock, !!b.unlock, id],
      );
      if (b.active === false) await this.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = ? AND revoked_at IS NULL', [id]);
      await this.events.audit(u, 'user', id, b.role && b.role !== before.role ? 'role_changed' : 'updated', before, b);
    });
    invalidateUserCache(id);
    return this.db.one('SELECT id, email, full_name, role, active, is_sales, timezone, phone FROM users WHERE id = ?', [id]);
  }

  @Get('admin/invitations')
  @RequirePerm(P.USER_MANAGE)
  async invitations() {
    return this.db.query('SELECT id, email, full_name, role, team_id, expires_at, accepted_at, revoked_at, created_at FROM invitations ORDER BY created_at DESC');
  }

  @Post('admin/invitations')
  @RequirePerm(P.USER_MANAGE)
  async invite(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(
      z.object({ email: z.string().email(), full_name: z.string().max(120).optional(), role: z.string(), team_id: z.string().uuid().nullable().optional() }),
      body,
    );
    if (b.role === 'service') throw badRequest('Service accounts are created via API keys, not invitations');
    if (!(await this.db.one('SELECT key FROM roles WHERE key = ?', [b.role]))) throw badRequest('Unknown role');
    if (await this.db.one('SELECT id FROM users WHERE lower(email) = lower(?)', [b.email])) throw badRequest('User already exists');
    const token = randomToken(32);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query(
        `INSERT INTO invitations (id, email, full_name, role, team_id, token_hash, expires_at, invited_by) VALUES (?, ?, ?, ?, ?, ?, now() + interval '7 days', ?)`,
        [id, b.email, b.full_name ?? null, b.role, b.team_id ?? null, sha256(token), u.id],
      );
      await this.events.audit(u, 'invitation', id, 'created', null, { email: b.email, role: b.role });
    });
    const link = `${config.frontendUrl}/accept-invite?token=${token}`;
    await this.notifications.sendSystemEmail(b.email, 'You are invited to the AI Automation Labs CRM', `Accept your invitation: ${link}\nThis link expires in 7 days.`);
    return { id, invite_link: link };
  }

  @Delete('admin/invitations/:id')
  @RequirePerm(P.USER_MANAGE)
  async revokeInvite(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query('UPDATE invitations SET revoked_at = now() WHERE id = ? AND accepted_at IS NULL', [id]);
    await this.events.audit(u, 'invitation', id, 'revoked');
    return { ok: true };
  }

  @Post('admin/users/:id/revoke-sessions')
  @HttpCode(200)
  @RequirePerm(P.USER_MANAGE)
  async revokeSessions(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = ? AND revoked_at IS NULL', [id]);
    await this.events.audit(u, 'user', id, 'sessions_revoked');
    return { ok: true };
  }

  // ---------------- Teams ----------------
  @Post('admin/teams')
  @RequirePerm(P.USER_MANAGE)
  async createTeam(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(z.object({ name: z.string().min(2).max(80), manager_id: z.string().uuid().nullable().optional() }), body);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query('INSERT INTO teams (id, name, manager_id) VALUES (?, ?, ?)', [id, b.name, b.manager_id ?? null]);
      await this.events.audit(u, 'team', id, 'created', null, b);
    });
    invalidateUserCache();
    return { id };
  }

  @Patch('admin/teams/:id')
  @RequirePerm(P.USER_MANAGE)
  async updateTeam(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    const b = parse(
      z.object({ name: z.string().min(2).max(80).optional(), manager_id: z.string().uuid().nullable().optional(), member_ids: z.array(z.string().uuid()).optional() }),
      body,
    );
    const before = await this.db.one<any>('SELECT * FROM teams WHERE id = ?', [id]);
    if (!before) throw notFound('Team');
    await this.db.tx(async () => {
      await this.db.query(
        'UPDATE teams SET name = COALESCE(?, name), manager_id = CASE WHEN ? THEN ? ELSE manager_id END WHERE id = ?',
        [b.name, b.manager_id !== undefined, b.manager_id ?? null, id],
      );
      if (b.member_ids) {
        // Effective-dated membership: end removed members, add new ones.
        await this.db.query('UPDATE team_memberships SET ended_at = now() WHERE team_id = ? AND ended_at IS NULL AND NOT (user_id = ANY(?::uuid[]))', [id, b.member_ids]);
        for (const m of b.member_ids) {
          const has = await this.db.one('SELECT id FROM team_memberships WHERE team_id = ? AND user_id = ? AND ended_at IS NULL', [id, m]);
          if (!has) await this.db.query('INSERT INTO team_memberships (id, team_id, user_id) VALUES (?, ?, ?)', [uuid(), id, m]);
        }
      }
      await this.events.audit(u, 'team', id, 'updated', before, b);
    });
    invalidateUserCache();
    return { ok: true };
  }

  // ---------------- API keys (scoped integration identities) ----------------
  @Get('admin/api-keys')
  @RequirePerm(P.INTEGRATION_MANAGE)
  async apiKeys() {
    return this.db.query(
      `SELECT k.id, k.name, k.key_prefix, k.scopes, k.revoked_at, k.last_used_at, k.created_at, u.full_name AS user_name
       FROM api_keys k JOIN users u ON u.id = k.user_id ORDER BY k.created_at DESC`,
    );
  }

  @Post('admin/api-keys')
  @RequirePerm(P.INTEGRATION_MANAGE)
  async createApiKey(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(z.object({ name: z.string().min(2).max(80), scopes: z.array(z.string()).min(1) }), body);
    const svc = await this.db.one<any>(`SELECT id FROM users WHERE is_service AND role = 'service' AND active ORDER BY created_at LIMIT 1`);
    if (!svc) throw badRequest('No active service user');
    const allowed = new Set((await this.db.query<any>(`SELECT permission FROM role_permissions WHERE role_key = 'service'`)).map((r) => r.permission));
    const bad = b.scopes.filter((s) => !allowed.has(s));
    if (bad.length) throw badRequest(`Scopes not permitted for service accounts: ${bad.join(', ')}`);
    const key = 'crm_' + randomToken(32);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query('INSERT INTO api_keys (id, name, user_id, key_prefix, key_hash, scopes, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        id, b.name, svc.id, key.slice(0, 10), sha256(key), JSON.stringify(b.scopes), u.id,
      ]);
      await this.events.audit(u, 'api_key', id, 'created', null, { name: b.name, scopes: b.scopes });
    });
    return { id, api_key: key, note: 'Store this key now. It will not be shown again.' };
  }

  @Delete('admin/api-keys/:id')
  @RequirePerm(P.INTEGRATION_MANAGE)
  async revokeApiKey(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query('UPDATE api_keys SET revoked_at = now() WHERE id = ?', [id]);
    await this.events.audit(u, 'api_key', id, 'revoked');
    return { ok: true };
  }

  // ---------------- Audit log viewer ----------------
  @Get('admin/audit-logs')
  @RequirePerm(P.AUDIT_READ)
  async audit(@Query() q: any) {
    const page = Math.max(1, parseInt(q.page ?? '1', 10));
    const size = Math.min(200, parseInt(q.page_size ?? '50', 10));
    const conds: string[] = [];
    const params: any[] = [];
    if (q.entity_type) conds.push('a.entity_type = ?') && params.push(q.entity_type);
    if (q.entity_id) conds.push('a.entity_id = ?') && params.push(q.entity_id);
    if (q.actor_id) conds.push('a.actor_id = ?') && params.push(q.actor_id);
    if (q.action) conds.push('a.action = ?') && params.push(q.action);
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const items = await this.db.query(
      `SELECT a.*, u.full_name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id ${where}
       ORDER BY a.occurred_at DESC LIMIT ? OFFSET ?`,
      [...params, size, (page - 1) * size],
    );
    const total = await this.db.one<any>(`SELECT count(*)::int AS c FROM audit_logs a ${where}`, params);
    return { items, page, page_size: size, total: total.c };
  }
}
