import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { assertProductionConfig, config } from './config';
import { Db } from './db/db';
import { migrate } from './db/migrate';
import { AppModule } from './app.module';
import { WorkerService } from './core/worker.service';

/**
 * Standalone background worker (outbox dispatcher, automations, jobs, scheduler).
 * Use with WORKER_INLINE=false on the API and a PostgreSQL DATABASE_URL; several workers can
 * run safely because jobs are claimed with FOR UPDATE SKIP LOCKED and schedules are idempotent.
 */
async function main() {
  assertProductionConfig();
  if (!config.databaseUrl) {
    console.error('The standalone worker needs DATABASE_URL (the embedded database allows only one process). Use WORKER_INLINE=true instead.');
    process.exit(1);
  }
  const db = await Db.connect();
  await migrate(db, () => undefined);
  const ctx = await NestFactory.createApplicationContext(AppModule.forRoot(db), { logger: ['error', 'warn', 'log'] });
  ctx.enableShutdownHooks();
  ctx.get(WorkerService).start();
  const stop = async () => {
    await ctx.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
