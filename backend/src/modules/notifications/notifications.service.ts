import { Controller, Get, HttpCode, Injectable, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser } from '../../common/auth';
import { pageParams } from '../../common/http';
import { uuid } from '../../common/util';
import { config } from '../../config';

export type EmailSender = (to: string, subject: string, body: string) => Promise<void>;

@Injectable()
export class NotificationsService {
  private emailSender: EmailSender | null = null;
  constructor(private db: Db) {}

  registerEmailSender(fn: EmailSender) {
    this.emailSender = fn;
  }

  /** Idempotent: the same idempotency_key never creates a second notification (safe on retries). */
  async notify(n: {
    recipient_id: string;
    type: string;
    title: string;
    body?: string | null;
    link?: string | null;
    entity_type?: string | null;
    entity_id?: string | null;
    idempotency_key?: string | null;
  }): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO notifications (id, recipient_id, type, title, body, link, entity_type, entity_id, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [uuid(), n.recipient_id, n.type, n.title.slice(0, 300), n.body ?? null, n.link ?? null, n.entity_type ?? null, n.entity_id ?? null, n.idempotency_key ?? null],
    );
    return rows.length > 0;
  }

  async managersOf(userId: string | null): Promise<string[]> {
    if (userId) {
      const rows = await this.db.query<{ manager_id: string }>(
        `SELECT DISTINCT t.manager_id FROM teams t JOIN team_memberships m ON m.team_id = t.id
          WHERE m.user_id = ? AND m.ended_at IS NULL AND t.manager_id IS NOT NULL AND t.manager_id <> ?`,
        [userId, userId],
      );
      if (rows.length) return rows.map((r) => r.manager_id);
    }
    return this.usersWithRole('sales_manager');
  }

  async usersWithRole(role: string): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>('SELECT id FROM users WHERE role = ? AND active AND NOT is_service', [role]);
    return rows.map((r) => r.id);
  }

  async sendSystemEmail(to: string, subject: string, body: string) {
    if (this.emailSender) {
      try {
        await this.emailSender(to, subject, body);
        return;
      } catch (e) {
        console.error('[email] provider failed, falling back to log:', (e as Error).message);
      }
    }
    if (!config.isProd) console.log(`[email:dev] to=${to} subject="${subject}"\n${body}`);
    else console.log(`[email] no email provider configured; message to ${to.replace(/(.).*@/, '$1***@')} not sent`);
  }
}

@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(private db: Db) {}

  @Get()
  async list(@CurrentUser() u: AuthUser, @Query() q: any) {
    const { page, pageSize, offset } = pageParams(q, 100);
    const unreadOnly = q.status === 'unread';
    const where = `recipient_id = ?${unreadOnly ? ` AND status = 'unread'` : ''}`;
    const items = await this.db.query(`SELECT * FROM notifications WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [u.id, pageSize, offset]);
    const total = await this.db.one<any>(`SELECT count(*)::int AS c FROM notifications WHERE ${where}`, [u.id]);
    const unread = await this.db.one<any>(`SELECT count(*)::int AS c FROM notifications WHERE recipient_id = ? AND status = 'unread'`, [u.id]);
    return { items, page, page_size: pageSize, total: total.c, unread: unread.c };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.db.query(`UPDATE notifications SET status = 'read', read_at = now() WHERE id = ? AND recipient_id = ?`, [id, u.id]);
    return { ok: true };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentUser() u: AuthUser) {
    await this.db.query(`UPDATE notifications SET status = 'read', read_at = now() WHERE recipient_id = ? AND status = 'unread'`, [u.id]);
    return { ok: true };
  }
}
