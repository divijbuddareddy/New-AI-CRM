import { Body, Controller, Get, Param, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import * as fs from 'fs';
import * as path from 'path';
import { Db } from '../../db/db';
import { AuthUser, CurrentUser, Public, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { badRequest, forbidden, notFound } from '../../common/http';
import { loadScoped } from '../../common/scope';
import { hmacSha256, safeEqual, sha256, uuid } from '../../common/util';
import { config } from '../../config';
import { EventsService } from '../../core/events.service';

const BLOCKED_EXT = /\.(exe|bat|cmd|com|scr|js|vbs|ps1|msi|jar|sh|dll|apk|html?)$/i;
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!';

/**
 * Private file storage (proposals, attachments, exports). Local-disk adapter with the same contract as an
 * S3-compatible bucket: private by default, short-lived signed download URLs, upload scanning hook.
 */
export interface Scanner {
  scan(buf: Buffer, filename: string): Promise<'clean' | 'infected' | 'blocked'>;
}
export const basicScanner: Scanner = {
  async scan(buf, filename) {
    if (BLOCKED_EXT.test(filename)) return 'blocked';
    if (buf.includes(Buffer.from(EICAR))) return 'infected';
    // Executables disguised with another extension (MZ / ELF headers)
    if (buf.subarray(0, 2).toString() === 'MZ' || buf.subarray(0, 4).toString('hex') === '7f454c46') return 'blocked';
    return 'clean';
  },
};

@ApiTags('files')
@Controller('files')
export class FilesController {
  constructor(private db: Db, private events: EventsService) {}

  private dir() {
    const d = path.resolve(config.fileStorageDir);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  @Post()
  @RequirePerm(P.FILE_UPLOAD)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  async upload(@CurrentUser() u: AuthUser, @UploadedFile() file: any, @Body() body: any) {
    if (!file) throw badRequest('No file uploaded (multipart field "file")');
    const entityType = body.entity_type;
    if (entityType && !['lead', 'deal', 'organization', 'contact'].includes(entityType)) throw badRequest('Invalid entity_type');
    if (entityType) await loadScoped(this.db, u, entityType, body.entity_id);
    const filename = path.basename(String(file.originalname)).replace(/[^\w.\- ]+/g, '_').slice(0, 200);
    const status = await basicScanner.scan(file.buffer, filename);
    if (status !== 'clean') throw badRequest(`File rejected by upload scan (${status})`);
    const id = uuid();
    const key = `${new Date().toISOString().slice(0, 7)}/${id}`;
    fs.mkdirSync(path.join(this.dir(), path.dirname(key)), { recursive: true });
    fs.writeFileSync(path.join(this.dir(), key), file.buffer);
    await this.db.query(
      'INSERT INTO files (id, storage_key, filename, content_type, size_bytes, sha256, entity_type, entity_id, scan_status, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, key, filename, file.mimetype, file.size, sha256(file.buffer), entityType ?? null, body.entity_id ?? null, status, u.id],
    );
    await this.events.audit(u, 'file', id, 'uploaded', null, { filename, entity_type: entityType, entity_id: body.entity_id });
    return { id, filename, size_bytes: file.size };
  }

  @Get()
  async list(@CurrentUser() u: AuthUser, @Query('entity_type') entityType: string, @Query('entity_id') entityId: string) {
    if (!entityType || !entityId) throw badRequest('entity_type and entity_id are required');
    await loadScoped(this.db, u, entityType as any, entityId);
    return this.db.query(
      `SELECT f.id, f.filename, f.content_type, f.size_bytes, f.created_at, u.full_name AS uploaded_by_name FROM files f LEFT JOIN users u ON u.id = f.uploaded_by
        WHERE f.entity_type = ? AND f.entity_id = ? ORDER BY f.created_at DESC`,
      [entityType, entityId],
    );
  }

  /** Short-lived signed URL (5 minutes) after a permission check on the owning record. */
  @Get(':id/url')
  async signedUrl(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const f = await this.db.one<any>('SELECT * FROM files WHERE id = ?', [id]);
    if (!f) throw notFound('File');
    if (f.entity_type) await loadScoped(this.db, u, f.entity_type, f.entity_id);
    else if (f.uploaded_by !== u.id) throw forbidden();
    const exp = Math.floor(Date.now() / 1000) + 300;
    const sig = hmacSha256(config.appSecret, `file:${id}:${exp}`);
    return { url: `/api/v1/files/${id}/download?exp=${exp}&sig=${sig}`, expires_at: new Date(exp * 1000).toISOString() };
  }

  @Public()
  @Get(':id/download')
  async download(@Param('id') id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: any) {
    if (!exp || !sig || Number(exp) < Date.now() / 1000 || !safeEqual(sig, hmacSha256(config.appSecret, `file:${id}:${exp}`))) throw forbidden('Link expired or invalid');
    const f = await this.db.one<any>('SELECT * FROM files WHERE id = ?', [id]);
    if (!f || f.scan_status !== 'clean') throw notFound('File');
    res.setHeader('Content-Type', f.content_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    fs.createReadStream(path.join(this.dir(), f.storage_key)).pipe(res);
  }
}
