import 'reflect-metadata';
import { assertProductionConfig, config } from './config';
import { createApp } from './app.module';

async function bootstrap() {
  assertProductionConfig();
  const { app, db } = await createApp();
  await app.listen(config.port);
  console.log(`[api] listening on http://localhost:${config.port}/api/v1 (db: ${db.kind}${config.isProd ? '' : `, docs: http://localhost:${config.port}/api/docs`})`);
  const stop = async () => {
    await app.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
bootstrap().catch((e) => {
  console.error(e);
  process.exit(1);
});
