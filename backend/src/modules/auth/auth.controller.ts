import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { authenticator } from 'otplib';
import { z } from 'zod';
import { Db } from '../../db/db';
import { config } from '../../config';
import { AuthUser, CurrentUser, Public, invalidateUserCache, signAccessToken } from '../../common/auth';
import { badRequest, parse, unauthorized } from '../../common/http';
import { decryptSecret, encryptSecret, randomToken, sha256, uuid } from '../../common/util';
import { EventsService } from '../../core/events.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../../core/settings.service';

const REFRESH_COOKIE = 'crm_rt';
const attempts = new Map<string, { n: number; at: number }>();

function readCookie(req: any, name: string): string | null {
  const raw: string = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export const passwordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters')
  .regex(/[A-Za-z]/, 'Password must contain a letter')
  .regex(/\d/, 'Password must contain a number');

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private db: Db, private events: EventsService, private notifications: NotificationsService, private settings: SettingsService) {}

  private rateLimit(key: string) {
    const now = Date.now();
    const a = attempts.get(key);
    if (a && now - a.at < 15 * 60000 && a.n >= 10) throw new (require('../../common/http').AppError)(429, 'Too many attempts. Try again later.');
    attempts.set(key, a && now - a.at < 15 * 60000 ? { n: a.n + 1, at: a.at } : { n: 1, at: now });
  }

  private async issueSession(user: any, req: any, res: any, familyId = uuid()) {
    const refresh = randomToken(48);
    await this.db.query(
      `INSERT INTO sessions (id, user_id, refresh_hash, family_id, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, now() + (? || ' seconds')::interval, ?, ?)`,
      [uuid(), user.id, sha256(refresh), familyId, String(config.refreshTokenTtlSec), String(req.headers['user-agent'] ?? '').slice(0, 300), req.ip ?? null],
    );
    res.cookie?.(REFRESH_COOKIE, refresh, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      path: '/api/v1/auth',
      maxAge: config.refreshTokenTtlSec * 1000,
    });
    await this.db.query('UPDATE users SET last_login_at = now(), failed_logins = 0, locked_until = NULL WHERE id = ?', [user.id]);
    return {
      access_token: signAccessToken(user.id, user.role),
      expires_in: config.accessTokenTtlSec,
      refresh_token: refresh, // also returned for non-browser API clients; browsers use the httpOnly cookie
      user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role },
    };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const b = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), body);
    this.rateLimit('login:' + b.email.toLowerCase());
    const user = await this.db.one<any>('SELECT * FROM users WHERE lower(email) = lower(?) AND is_service = FALSE', [b.email]);
    if (!user || !user.active || !user.password_hash) throw unauthorized('Invalid email or password');
    if (user.locked_until && new Date(user.locked_until) > new Date()) throw unauthorized('Account temporarily locked. Try again later.');
    if (!(await bcrypt.compare(b.password, user.password_hash))) {
      await this.db.query(
        `UPDATE users SET failed_logins = failed_logins + 1,
           locked_until = CASE WHEN failed_logins + 1 >= 8 THEN now() + interval '15 minutes' ELSE locked_until END WHERE id = ?`,
        [user.id],
      );
      throw unauthorized('Invalid email or password');
    }
    if (user.mfa_enabled) {
      const mfaToken = jwt.sign({ sub: user.id, typ: 'mfa' }, config.jwtSecret, { expiresIn: 300, issuer: 'crm' });
      return { mfa_required: true, mfa_token: mfaToken };
    }
    await this.events.audit({ id: user.id, via: 'jwt', requestId: req.requestId } as any, 'user', user.id, 'login');
    return this.issueSession(user, req, res);
  }

  @Public()
  @Post('mfa/verify')
  @HttpCode(200)
  async mfaVerify(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const b = parse(z.object({ mfa_token: z.string(), code: z.string().regex(/^\d{6}$/) }), body);
    let payload: any;
    try {
      payload = jwt.verify(b.mfa_token, config.jwtSecret, { issuer: 'crm' });
    } catch {
      throw unauthorized('MFA session expired. Sign in again.');
    }
    if (payload.typ !== 'mfa') throw unauthorized();
    this.rateLimit('mfa:' + payload.sub);
    const user = await this.db.one<any>('SELECT * FROM users WHERE id = ? AND active', [payload.sub]);
    if (!user?.mfa_secret_enc) throw unauthorized();
    if (!authenticator.check(b.code, decryptSecret(user.mfa_secret_enc)!)) throw unauthorized('Invalid MFA code');
    await this.events.audit({ id: user.id, via: 'jwt', requestId: req.requestId } as any, 'user', user.id, 'login_mfa');
    return this.issueSession(user, req, res);
  }

  /** Refresh-token rotation with reuse detection: reusing a rotated token revokes the whole session family. */
  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const token = readCookie(req, REFRESH_COOKIE) ?? body?.refresh_token;
    if (!token) throw unauthorized('No refresh token');
    const s = await this.db.one<any>('SELECT * FROM sessions WHERE refresh_hash = ?', [sha256(token)]);
    if (!s) throw unauthorized('Invalid refresh token');
    if (s.revoked_at) {
      await this.db.query('UPDATE sessions SET revoked_at = now() WHERE family_id = ? AND revoked_at IS NULL', [s.family_id]);
      throw unauthorized('Refresh token reuse detected; all sessions in this family were revoked');
    }
    if (new Date(s.expires_at) < new Date()) throw unauthorized('Session expired');
    const user = await this.db.one<any>('SELECT * FROM users WHERE id = ? AND active', [s.user_id]);
    if (!user) throw unauthorized();
    await this.db.query('UPDATE sessions SET revoked_at = now() WHERE id = ?', [s.id]);
    return this.issueSession(user, req, res, s.family_id);
  }

  @Public()
  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: any, @Res({ passthrough: true }) res: any, @Body() body: any) {
    const token = readCookie(req, REFRESH_COOKIE) ?? body?.refresh_token;
    if (token) {
      const s = await this.db.one<any>('SELECT family_id FROM sessions WHERE refresh_hash = ?', [sha256(token)]);
      if (s) await this.db.query('UPDATE sessions SET revoked_at = now() WHERE family_id = ? AND revoked_at IS NULL', [s.family_id]);
    }
    res.clearCookie?.(REFRESH_COOKIE, { path: '/api/v1/auth' });
    return { ok: true };
  }

  @Get('me')
  async me(@CurrentUser() u: AuthUser) {
    const row = await this.db.one<any>('SELECT id, email, full_name, role, timezone, mfa_enabled, phone FROM users WHERE id = ?', [u.id]);
    const role = await this.db.one<any>('SELECT name FROM roles WHERE key = ?', [u.role]);
    const unread = await this.db.one<any>(`SELECT count(*)::int AS c FROM notifications WHERE recipient_id = ? AND status = 'unread'`, [u.id]);
    return {
      ...row,
      role_name: role?.name,
      scope: u.scope,
      permissions: [...u.permissions].sort(),
      team_ids: u.teamIds,
      managed_team_ids: u.managedTeamIds,
      unread_notifications: unread?.c ?? 0,
    };
  }

  @Post('change-password')
  @HttpCode(200)
  async changePassword(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(z.object({ current_password: z.string(), new_password: passwordSchema }), body);
    const row = await this.db.one<any>('SELECT password_hash FROM users WHERE id = ?', [u.id]);
    if (!row?.password_hash || !(await bcrypt.compare(b.current_password, row.password_hash))) throw badRequest('Current password is incorrect');
    await this.db.tx(async () => {
      await this.db.query('UPDATE users SET password_hash = ?, updated_at = now() WHERE id = ?', [await bcrypt.hash(b.new_password, 10), u.id]);
      await this.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = ? AND revoked_at IS NULL', [u.id]);
      await this.events.audit(u, 'user', u.id, 'password_changed');
    });
    return { ok: true, message: 'Password changed. Other sessions were signed out.' };
  }

  @Post('mfa/setup')
  @HttpCode(200)
  async mfaSetup(@CurrentUser() u: AuthUser) {
    const secret = authenticator.generateSecret();
    await this.db.query('UPDATE users SET mfa_secret_enc = ?, mfa_enabled = FALSE WHERE id = ?', [encryptSecret(secret), u.id]);
    return { secret, otpauth_url: authenticator.keyuri(u.email, 'AI Automation Labs CRM', secret) };
  }

  @Post('mfa/enable')
  @HttpCode(200)
  async mfaEnable(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), body);
    const row = await this.db.one<any>('SELECT mfa_secret_enc FROM users WHERE id = ?', [u.id]);
    if (!row?.mfa_secret_enc || !authenticator.check(b.code, decryptSecret(row.mfa_secret_enc)!)) throw badRequest('Invalid code');
    await this.db.query('UPDATE users SET mfa_enabled = TRUE WHERE id = ?', [u.id]);
    await this.events.audit(u, 'user', u.id, 'mfa_enabled');
    return { ok: true };
  }

  @Post('mfa/disable')
  @HttpCode(200)
  async mfaDisable(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(z.object({ password: z.string() }), body);
    const row = await this.db.one<any>('SELECT password_hash FROM users WHERE id = ?', [u.id]);
    if (!row?.password_hash || !(await bcrypt.compare(b.password, row.password_hash))) throw badRequest('Password is incorrect');
    await this.db.query('UPDATE users SET mfa_enabled = FALSE, mfa_secret_enc = NULL WHERE id = ?', [u.id]);
    await this.events.audit(u, 'user', u.id, 'mfa_disabled');
    return { ok: true };
  }

  /** Always returns OK (no account enumeration). The reset link is delivered via the email adapter. */
  @Public()
  @Post('password-reset/request')
  @HttpCode(200)
  async resetRequest(@Body() body: any) {
    const b = parse(z.object({ email: z.string().email() }), body);
    this.rateLimit('reset:' + b.email.toLowerCase());
    const user = await this.db.one<any>('SELECT id, email FROM users WHERE lower(email) = lower(?) AND active AND NOT is_service', [b.email]);
    if (user) {
      const token = randomToken(32);
      await this.db.query(`INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, now() + interval '1 hour')`, [uuid(), user.id, sha256(token)]);
      await this.notifications.sendSystemEmail(user.email, 'Reset your CRM password', `Reset link: ${config.frontendUrl}/reset-password?token=${token}\nThis link expires in 1 hour.`);
    }
    return { ok: true, message: 'If the account exists, a reset link has been sent.' };
  }

  @Public()
  @Post('password-reset/confirm')
  @HttpCode(200)
  async resetConfirm(@Body() body: any) {
    const b = parse(z.object({ token: z.string().min(10), new_password: passwordSchema }), body);
    const r = await this.db.one<any>('SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > now()', [sha256(b.token)]);
    if (!r) throw badRequest('Reset link is invalid or expired');
    await this.db.tx(async () => {
      await this.db.query('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', [await bcrypt.hash(b.new_password, 10), r.user_id]);
      await this.db.query('UPDATE password_resets SET used_at = now() WHERE id = ?', [r.id]);
      await this.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = ? AND revoked_at IS NULL', [r.user_id]);
      await this.events.audit({ id: r.user_id, via: 'jwt' } as any, 'user', r.user_id, 'password_reset');
    });
    return { ok: true };
  }

  @Public()
  @Get('invitations/lookup')
  async lookupInvite(@Req() req: any) {
    const token = String(req.query.token ?? '');
    const inv = await this.db.one<any>('SELECT email, full_name, role FROM invitations WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()', [sha256(token)]);
    if (!inv) throw badRequest('Invitation is invalid or expired');
    return inv;
  }

  @Public()
  @Post('invitations/accept')
  @HttpCode(200)
  async acceptInvite(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const b = parse(z.object({ token: z.string(), full_name: z.string().min(2).max(120), password: passwordSchema }), body);
    const inv = await this.db.one<any>('SELECT * FROM invitations WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()', [sha256(b.token)]);
    if (!inv) throw badRequest('Invitation is invalid or expired');
    const exists = await this.db.one('SELECT id FROM users WHERE lower(email) = lower(?)', [inv.email]);
    if (exists) throw badRequest('A user with this email already exists');
    const id = uuid();
    await this.db.tx(async () => {
      const isSales = ['sales_exec', 'sales_manager'].includes(inv.role);
      await this.db.query('INSERT INTO users (id, email, full_name, password_hash, role, is_sales) VALUES (?, ?, ?, ?, ?, ?)', [id, inv.email, b.full_name, await bcrypt.hash(b.password, 10), inv.role, isSales]);
      if (inv.team_id) await this.db.query('INSERT INTO team_memberships (id, team_id, user_id) VALUES (?, ?, ?)', [uuid(), inv.team_id, id]);
      await this.db.query('UPDATE invitations SET accepted_at = now() WHERE id = ?', [inv.id]);
      await this.events.audit({ id, via: 'jwt' } as any, 'user', id, 'invitation_accepted', null, { email: inv.email, role: inv.role });
    });
    invalidateUserCache();
    const user = await this.db.one<any>('SELECT * FROM users WHERE id = ?', [id]);
    return this.issueSession(user, req, res);
  }

  /** Public: lets the login page know whether to show a "Sign up" link. */
  @Public()
  @Get('signup-status')
  async signupStatus() {
    const s = await this.settings.get('signup');
    return { enabled: !!s?.enabled };
  }

  /** Public self-service sign-up. Disabled unless an admin turns it on; role comes from settings, never from the client. */
  @Public()
  @Post('signup')
  @HttpCode(200)
  async signup(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const s = await this.settings.get('signup');
    if (!s?.enabled) throw badRequest('Sign-up is not available. Ask an administrator for an invitation.');
    this.rateLimit('signup:' + (req.ip ?? 'unknown'));
    const b = parse(z.object({ full_name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200), password: passwordSchema }), body);
    const email = b.email.toLowerCase();
    const exists = await this.db.one('SELECT id FROM users WHERE lower(email) = ?', [email]);
    if (exists) throw badRequest('An account with this email already exists. Sign in instead.');
    const role = String(s.role);
    const id = uuid();
    await this.db.tx(async () => {
      await this.db.query('INSERT INTO users (id, email, full_name, password_hash, role, is_sales) VALUES (?, ?, ?, ?, ?, ?)', [id, email, b.full_name, await bcrypt.hash(b.password, 10), role, ['sales_exec', 'sales_manager'].includes(role)]);
      await this.events.audit({ id, via: 'jwt' } as any, 'user', id, 'self_signup', null, { email, role, ip: req.ip ?? null });
    });
    invalidateUserCache();
    const user = await this.db.one<any>('SELECT * FROM users WHERE id = ?', [id]);
    return this.issueSession(user, req, res);
  }
}
