import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import * as path from 'path';
import * as fs from 'fs';
import { z } from 'zod';
import { Db } from '../db/db';
import { AuthUser, CurrentUser, RequirePerm } from '../common/auth';
import { P } from '../common/permissions';
import { badRequest, notFound, parse } from '../common/http';
import { config } from '../config';
import { EventsService } from '../core/events.service';
import { loadMapping, rollbackBatch, runLoad, runProfile, writeSampleExport } from './legacy-etl';

/**
 * Admin access to the legacy ETL. Exports are read only from sub-folders of
 * LEGACY_IMPORT_DIR (default ./data/legacy) so the API can never read arbitrary paths.
 */
@ApiTags('migration')
@Controller('admin/migration')
export class MigrationController {
  constructor(private db: Db, private events: EventsService) {}

  private folder(name: string) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) throw badRequest('Folder must be a simple name inside the legacy import directory');
    const root = path.resolve(config.legacyImportDir);
    const dir = path.resolve(root, name);
    if (!dir.startsWith(root + path.sep)) throw badRequest('Invalid folder');
    return dir;
  }

  @Get('folders')
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  folders() {
    const root = path.resolve(config.legacyImportDir);
    const list = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
    return { root, folders: list };
  }

  @Get('batches')
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  batches() {
    return this.db.query(
      `SELECT b.id, b.source, b.mode, b.status, b.stats, b.started_at, b.finished_at,
              (SELECT count(*)::int FROM legacy_id_map m WHERE m.batch_id = b.id) AS mapped_records
         FROM migration_batches b ORDER BY b.started_at DESC LIMIT 100`,
    );
  }

  @Get('batches/:id')
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  async batch(@Param('id') id: string) {
    const b = await this.db.one('SELECT * FROM migration_batches WHERE id = ?', [id]);
    if (!b) throw notFound('Batch');
    return b;
  }

  @Post('sample')
  @HttpCode(200)
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  sample(@CurrentUser() u: AuthUser) {
    const dir = this.folder('sample-frappe-export');
    writeSampleExport(dir);
    return { folder: 'sample-frappe-export', path: dir };
  }

  @Post('profile')
  @HttpCode(200)
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  async profile(@Body() body: any) {
    const b = parse(z.object({ folder: z.string() }), body);
    const dir = this.folder(b.folder);
    if (!fs.existsSync(dir)) throw notFound('Folder');
    return runProfile(this.db, dir, loadMapping(dir));
  }

  @Post('load')
  @HttpCode(200)
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  async load(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(z.object({ folder: z.string(), approve_unmapped: z.boolean().default(false) }), body);
    const dir = this.folder(b.folder);
    if (!fs.existsSync(dir)) throw notFound('Folder');
    try {
      const r = await runLoad(this.db, dir, loadMapping(dir), { approveUnmapped: b.approve_unmapped });
      await this.events.audit(u, 'migration_batch', r.batch_id, 'loaded', null, { folder: b.folder, stats: r.stats, approve_unmapped: b.approve_unmapped });
      return r;
    } catch (e: any) {
      throw badRequest(e?.message ?? String(e));
    }
  }

  @Post('batches/:id/rollback')
  @HttpCode(200)
  @RequirePerm(P.DATA_IMPORT, P.CONFIG_MANAGE)
  async rollback(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    try {
      const r = await rollbackBatch(this.db, id);
      await this.events.audit(u, 'migration_batch', id, 'rolled_back', null, r);
      return r;
    } catch (e: any) {
      throw badRequest(e?.message ?? String(e));
    }
  }
}
