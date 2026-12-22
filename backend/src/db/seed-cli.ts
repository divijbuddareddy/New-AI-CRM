import { config } from '../config';
import { Db } from './db';
import { migrate } from './migrate';
import { seedBase, seedDemoData, seedUsers } from './seed';

(async () => {
  const demo = process.argv.includes('--demo') || (config.seedDemo && !process.argv.includes('--no-demo'));
  const db = await Db.connect();
  try {
    await migrate(db);
    await seedBase(db);
    await seedUsers(db, { demo });
    if (demo && (config.seedSampleData || process.argv.includes('--sample-data'))) await seedDemoData(db);
    console.log('[seed] done');
  } finally {
    await db.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
